import { timingSafeEqual } from 'node:crypto';
import type { HandlerEvent } from '@netlify/functions';
import { audit } from '../audit';
import { requireUser, type SessionUser } from '../auth';
import type { Deps } from '../deps';
import { HttpError, json, parseJsonBody } from '../http';
import { localpartFromName, MATRIX_CLIENT_URL, MATRIX_SERVER_NAME, validateLocalpart } from '../matrix';
import { ProvisionerError } from '../provisioner';
import { hashLinkCode, provisionAccount } from './adminMatrix';

export const MAX_LINK_ATTEMPTS = 5;
export const MIN_CHAT_PASSWORD_LENGTH = 10;
export const MAX_CHAT_PASSWORD_LENGTH = 128;
const PASSWORD_CONTROL_RE = /[\u0000-\u001f\u007f]/;

async function getOwnAccount(deps: Deps, user: SessionUser) {
  const { data, error } = await deps.db
    .from('matrix_accounts')
    .select('matrix_user_id, origin, status, password_claim_allowed, password_claimed_at')
    .eq('profile_id', user.id)
    .maybeSingle();
  if (error) throw new HttpError(502, 'db_read_failed', 'Could not load chat status');
  return data;
}

// Self-setup is limited to website accounts an admin invited; anyone who
// signed up on their own still needs an admin. Read with the service role and
// fail closed.
async function wasInvited(deps: Deps, user: SessionUser) {
  const { data, error } = await deps.db.auth.admin.getUserById(user.id);
  return !error && Boolean(data.user?.invited_at);
}

// Members do not choose their chat username: it is their name as first.last.
// Returns null when the name does not make a valid username, so an admin has
// to choose one.
async function assignedLocalpart(deps: Deps, user: SessionUser) {
  const { data, error } = await deps.db.from('profiles').select('name').eq('id', user.id).maybeSingle();
  if (error) throw new HttpError(502, 'db_read_failed', 'Could not load your profile');
  const check = validateLocalpart(localpartFromName(data?.name));
  return check.ok ? check.localpart : null;
}

const localpartOf = (matrixUserId: string) => matrixUserId.slice(1, -`:${MATRIX_SERVER_NAME}`.length);

export async function getMemberMatrix(event: HandlerEvent, deps: Deps) {
  const user = await requireUser(event, deps.db);
  const account = await getOwnAccount(deps, user);
  const selfSetupAllowed = await wasInvited(deps, user);
  const { data: challenge } = await deps.db
    .from('matrix_link_challenges')
    .select('matrix_user_id, expires_at')
    .eq('profile_id', user.id)
    .is('consumed_at', null)
    .maybeSingle();
  return json(200, {
    homeserver: MATRIX_CLIENT_URL,
    selfSetupAllowed,
    assignedUsername: selfSetupAllowed && !account ? await assignedLocalpart(deps, user) : null,
    account: account
      ? {
          matrixUserId: account.matrix_user_id,
          origin: account.origin,
          status: account.status,
          passwordClaimAllowed: account.password_claim_allowed,
          passwordClaimedAt: account.password_claimed_at,
        }
      : null,
    pendingLink:
      challenge && new Date(challenge.expires_at) > deps.now()
        ? { matrixUserId: challenge.matrix_user_id, expiresAt: challenge.expires_at }
        : null,
  });
}

// The account is always created for the caller, with the username assigned
// from their name; a profileId or localpart in the body is ignored. Only an
// admin can give a member a different username.
async function setup(deps: Deps, user: SessionUser) {
  if (!(await wasInvited(deps, user))) {
    await audit(deps.db, {
      actorId: user.id,
      action: 'matrix.self_setup',
      outcome: 'denied',
      targetProfileId: user.id,
      details: { reason: 'not_invited' },
    });
    throw new HttpError(403, 'self_setup_not_allowed', 'Ask an admin to set up chat for your account');
  }
  // A retry of an unfinished attempt keeps the username it started with.
  const account = await getOwnAccount(deps, user);
  const localpart = account ? localpartOf(account.matrix_user_id) : await assignedLocalpart(deps, user);
  if (!localpart) {
    await audit(deps.db, {
      actorId: user.id,
      action: 'matrix.self_setup',
      outcome: 'denied',
      targetProfileId: user.id,
      details: { reason: 'no_assigned_username' },
    });
    throw new HttpError(409, 'username_needs_admin', 'Ask an admin to set up chat for your account');
  }
  return provisionAccount(deps, user.id, user.id, localpart, 'matrix.self_setup');
}

async function claimPassword(deps: Deps, user: SessionUser) {
  const account = await getOwnAccount(deps, user);
  if (!account || account.status !== 'active' || account.origin !== 'provisioned') {
    throw new HttpError(409, 'not_claimable', 'There is no chat password to collect for this account');
  }
  const base = { actorId: user.id, action: 'matrix.password_claim', targetProfileId: user.id, targetMatrixUserId: account.matrix_user_id };

  // Consume the permission first so concurrent clicks cannot issue two passwords.
  const { data: claimed } = await deps.db
    .from('matrix_accounts')
    .update({ password_claim_allowed: false, password_claimed_at: deps.now().toISOString(), updated_at: deps.now().toISOString() })
    .eq('profile_id', user.id)
    .eq('password_claim_allowed', true)
    .select('id');
  if (!claimed || claimed.length === 0) {
    await audit(deps.db, { ...base, outcome: 'denied', details: { reason: 'claim_not_allowed' } });
    throw new HttpError(409, 'claim_not_allowed', 'Your chat password was already collected. Ask an admin to issue a new one.');
  }

  let password: string;
  try {
    ({ password } = await deps.provisioner.issuePassword({ profileId: user.id, userId: account.matrix_user_id }));
  } catch (error) {
    const reason = error instanceof ProvisionerError ? error.code : 'provisioner_error';
    await deps.db
      .from('matrix_accounts')
      .update({ password_claim_allowed: true, password_claimed_at: account.password_claimed_at, updated_at: deps.now().toISOString() })
      .eq('profile_id', user.id);
    await audit(deps.db, { ...base, outcome: 'failure', details: { reason } });
    throw new HttpError(502, reason, 'Could not create your chat password. Please try again.', { retryable: true });
  }

  await audit(deps.db, { ...base, outcome: 'success' });
  return json(200, { matrixUserId: account.matrix_user_id, homeserver: MATRIX_CLIENT_URL, password });
}

async function setPassword(deps: Deps, user: SessionUser, body: Record<string, unknown>) {
  const account = await getOwnAccount(deps, user);
  if (!account || account.status !== 'active' || (account.origin !== 'provisioned' && account.origin !== 'linked')) {
    throw new HttpError(409, 'not_managed', 'You can only set a password for an active chat account.');
  }
  const password = body.password;
  if (typeof password !== 'string' || password.length < MIN_CHAT_PASSWORD_LENGTH) {
    throw new HttpError(400, 'invalid_password', `Password must be at least ${MIN_CHAT_PASSWORD_LENGTH} characters.`);
  }
  if (password.length > MAX_CHAT_PASSWORD_LENGTH) {
    throw new HttpError(400, 'invalid_password', `Password must be at most ${MAX_CHAT_PASSWORD_LENGTH} characters.`);
  }
  if (PASSWORD_CONTROL_RE.test(password)) {
    throw new HttpError(400, 'invalid_password', 'Password contains unsupported characters.');
  }

  const logoutDevices = body.logoutDevices === true;
  const allowLinked = account.origin === 'linked';
  const base = { actorId: user.id, action: 'matrix.password_set', targetProfileId: user.id, targetMatrixUserId: account.matrix_user_id };

  try {
    await deps.provisioner.setPassword({
      profileId: user.id,
      userId: account.matrix_user_id,
      password,
      logoutDevices,
      allowLinked,
    });
  } catch (error) {
    const reason = error instanceof ProvisionerError ? error.code : 'provisioner_error';
    await audit(deps.db, { ...base, outcome: 'failure', details: { reason, logoutDevices } });
    if (reason === 'not_managed') {
      throw new HttpError(403, 'not_managed', 'This chat account password cannot be changed from the website.');
    }
    throw new HttpError(502, reason, 'Could not update your chat password. Please try again.', { retryable: true });
  }

  const nowIso = deps.now().toISOString();
  await deps.db
    .from('matrix_accounts')
    .update({ password_claim_allowed: false, password_claimed_at: nowIso, updated_at: nowIso })
    .eq('profile_id', user.id);

  await audit(deps.db, { ...base, outcome: 'success', details: { logoutDevices } });
  return json(200, { ok: true, matrixUserId: account.matrix_user_id, homeserver: MATRIX_CLIENT_URL });
}

const normalizeCode = (raw: unknown) => (typeof raw === 'string' ? raw.toUpperCase().replace(/[\s-]/g, '') : '');

async function confirmLink(deps: Deps, user: SessionUser, body: Record<string, unknown>) {
  const code = normalizeCode(body.code);
  if (!/^[A-Z0-9]{8}$/.test(code)) throw new HttpError(400, 'invalid_code', 'Enter the 8-character code from your Matrix message');

  const { data: challenge, error } = await deps.db
    .from('matrix_link_challenges')
    .select('id, matrix_user_id, code_hash, attempts, expires_at')
    .eq('profile_id', user.id)
    .is('consumed_at', null)
    .maybeSingle();
  if (error) throw new HttpError(502, 'db_read_failed', 'Could not check the code');
  if (!challenge) throw new HttpError(404, 'no_pending_link', 'There is no pending chat link for your account');

  const base = { actorId: user.id, action: 'matrix.link_confirm', targetProfileId: user.id, targetMatrixUserId: challenge.matrix_user_id };
  const consume = () =>
    deps.db.from('matrix_link_challenges').update({ consumed_at: deps.now().toISOString() }).eq('id', challenge.id).is('consumed_at', null).select('id');

  if (new Date(challenge.expires_at) <= deps.now()) {
    await consume();
    await audit(deps.db, { ...base, outcome: 'failure', details: { reason: 'code_expired' } });
    throw new HttpError(410, 'code_expired', 'This code has expired. Ask an admin to send a new one.');
  }

  const expected = Buffer.from(challenge.code_hash, 'hex');
  const actual = Buffer.from(hashLinkCode(challenge.id, code), 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    const attempts = challenge.attempts + 1;
    await deps.db.from('matrix_link_challenges').update({ attempts }).eq('id', challenge.id);
    if (attempts >= MAX_LINK_ATTEMPTS) await consume();
    await audit(deps.db, { ...base, outcome: 'failure', details: { reason: 'invalid_code', attempts } });
    if (attempts >= MAX_LINK_ATTEMPTS) {
      throw new HttpError(429, 'too_many_attempts', 'Too many wrong codes. Ask an admin to send a new one.');
    }
    throw new HttpError(400, 'invalid_code', 'That code is not correct', { attemptsRemaining: MAX_LINK_ATTEMPTS - attempts });
  }

  const { data: consumed } = await consume();
  if (!consumed || consumed.length === 0) throw new HttpError(409, 'code_already_used', 'This code was already used');

  const { data: linked } = await deps.db
    .from('matrix_accounts')
    .update({ status: 'active', last_error_code: null, updated_at: deps.now().toISOString() })
    .eq('profile_id', user.id)
    .eq('matrix_user_id', challenge.matrix_user_id)
    .eq('status', 'link_pending')
    .select('id');
  if (!linked || linked.length === 0) {
    await audit(deps.db, { ...base, outcome: 'conflict', details: { reason: 'link_cancelled' } });
    throw new HttpError(409, 'link_cancelled', 'This link request was cancelled');
  }

  await audit(deps.db, { ...base, outcome: 'success' });
  return json(200, { status: 'active', matrixUserId: challenge.matrix_user_id });
}

export async function memberMatrixAction(event: HandlerEvent, deps: Deps) {
  const user = await requireUser(event, deps.db);
  const body = parseJsonBody(event);
  if (body.action === 'setup') return setup(deps, user);
  if (body.action === 'claim-password') return claimPassword(deps, user);
  if (body.action === 'set-password') return setPassword(deps, user, body);
  if (body.action === 'confirm-link') return confirmLink(deps, user, body);
  throw new HttpError(400, 'unknown_action', 'Unknown action');
}
