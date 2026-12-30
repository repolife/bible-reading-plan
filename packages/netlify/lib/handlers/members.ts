import type { HandlerEvent } from '@netlify/functions';
import type { User } from '@supabase/supabase-js';
import { SERVANT_ROLES } from '../../../frontend/src/utils/servantRoles.js';
import { audit } from '../audit';
import { requireAdmin } from '../auth';
import type { Deps } from '../deps';
import { HttpError, json, parseJsonBody, requireUuid } from '../http';
import { ProvisionerError } from '../provisioner';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const INACTIVITY_DAYS = 90;
const INACTIVITY_MS = INACTIVITY_DAYS * 24 * 60 * 60 * 1000;
// 100 years: Supabase Auth's standard way to indefinitely disable an account.
const DISABLE_BAN_DURATION = '876000h';
const DEFAULT_SWEEP_BUDGET_MS = 20_000;

function getBannedUntil(user: User | undefined): string | null {
  // The admin API returns banned_until, but supabase-js's User type omits it.
  return (user as (User & { banned_until?: string | null }) | undefined)?.banned_until ?? null;
}

function isUserBanned(user: User | undefined, now: Date): boolean {
  const bannedUntil = getBannedUntil(user);
  return bannedUntil ? new Date(bannedUntil).getTime() > now.getTime() : false;
}

function getLastActivityAt(user: User | undefined): string | null {
  if (!user) return null;
  return user.last_sign_in_at ?? user.invited_at ?? user.created_at ?? null;
}

function isUserInactive(user: User | undefined, now: Date): boolean {
  const lastActivity = getLastActivityAt(user);
  if (!lastActivity) return false;
  return now.getTime() - new Date(lastActivity).getTime() >= INACTIVITY_MS;
}

type DeliveryMode = 'email' | 'link';

function parseDeliveryMode(raw: unknown): DeliveryMode {
  if (raw === undefined || raw === null) return 'email';
  if (raw === 'email' || raw === 'link') return raw;
  throw new HttpError(400, 'invalid_mode', 'mode must be email or link');
}

function isEmailExistsError(error: { code?: string; status?: number } | null | undefined): boolean {
  return error?.code === 'email_exists' || error?.status === 422;
}

async function listAllAuthUsers(deps: Deps): Promise<User[]> {
  const users: User[] = [];
  const perPage = 1000;
  for (let page = 1; ; page++) {
    const { data, error } = await deps.db.auth.admin.listUsers({ page, perPage });
    if (error) throw new HttpError(502, 'auth_list_failed', 'Could not load members');
    users.push(...data.users);
    if (data.users.length < perPage) return users;
  }
}

export async function listMembers(event: HandlerEvent, deps: Deps) {
  await requireAdmin(event, deps.db, 'members.list');

  const [authUsers, profilesResult, matrixResult] = await Promise.all([
    listAllAuthUsers(deps),
    deps.db
      .from('profiles')
      .select('id, name, avatar_url, servant_roles, is_admin, hidden_from_directory, calendar_access, has_password, family_id, created_at'),
    deps.db
      .from('matrix_accounts')
      .select('profile_id, matrix_user_id, origin, status, attempts, last_error_code, password_claim_allowed, password_claimed_at, updated_at'),
  ]);
  if (profilesResult.error || matrixResult.error) throw new HttpError(502, 'db_read_failed', 'Could not load members');

  const profiles = new Map(profilesResult.data.map((p) => [p.id, p]));
  const matrix = new Map(matrixResult.data.map((m) => [m.profile_id, m]));
  const users = new Map(authUsers.map((u) => [u.id, u]));
  const ids = new Set([...users.keys(), ...profiles.keys()]);

  const now = deps.now();
  const members = [...ids].map((id) => {
    const user = users.get(id);
    const profile = profiles.get(id);
    const link = matrix.get(id);
    const isAdmin = profile?.is_admin === true;
    const bannedUntil = getBannedUntil(user);
    const isDisabled = isUserBanned(user, now);
    const isInactive = !isDisabled && !isAdmin && isUserInactive(user, now);
    return {
      id,
      email: user?.email ?? null,
      createdAt: user?.created_at ?? null,
      invitedAt: user?.invited_at ?? null,
      emailConfirmedAt: user?.email_confirmed_at ?? null,
      lastSignInAt: user?.last_sign_in_at ?? null,
      bannedUntil,
      isDisabled,
      isInactive,
      hasProfile: Boolean(profile),
      name: profile?.name ?? null,
      avatarUrl: profile?.avatar_url ?? null,
      servantRoles: profile?.servant_roles ?? [],
      isAdmin,
      hiddenFromDirectory: profile?.hidden_from_directory === true,
      calendarAccess: profile?.calendar_access ?? 'all',
      hasPassword: profile?.has_password === true,
      matrix: link
        ? {
            userId: link.matrix_user_id,
            origin: link.origin,
            status: link.status,
            attempts: link.attempts,
            lastErrorCode: link.last_error_code,
            passwordClaimAllowed: link.password_claim_allowed,
            passwordClaimedAt: link.password_claimed_at,
            updatedAt: link.updated_at,
          }
        : null,
    };
  });

  members.sort((a, b) => (a.name ?? a.email ?? '').localeCompare(b.name ?? b.email ?? ''));
  return json(200, { members, servantRoles: SERVANT_ROLES });
}

async function resendInvite(adminId: string, body: Record<string, unknown>, mode: DeliveryMode, deps: Deps) {
  const profileId = requireUuid(body.profileId, 'profileId');

  const { data: userData, error: userError } = await deps.db.auth.admin.getUserById(profileId);
  if (userError || !userData.user) {
    throw new HttpError(404, 'member_not_found', 'Member not found');
  }

  const target = userData.user;
  const email = target.email;
  if (!email) {
    throw new HttpError(400, 'no_email', 'This member does not have an email address');
  }
  if (target.last_sign_in_at) {
    await audit(deps.db, {
      actorId: adminId,
      action: 'members.invite_resend',
      outcome: 'conflict',
      targetProfileId: profileId,
      details: { mode, reason: 'already_signed_in' },
    });
    throw new HttpError(409, 'already_signed_in', 'This member has already signed in. Use password reset instead.');
  }

  const redirectTo = `${deps.siteUrl}/account`;

  if (mode === 'email') {
    const { error } = await deps.db.auth.admin.inviteUserByEmail(email, { redirectTo });
    if (error) {
      await audit(deps.db, {
        actorId: adminId,
        action: 'members.invite_resend',
        outcome: 'failure',
        targetProfileId: profileId,
        details: { mode, reason: error.code ?? 'unknown' },
      });
      throw new HttpError(502, 'invite_failed', 'The invitation could not be resent');
    }

    await audit(deps.db, {
      actorId: adminId,
      action: 'members.invite_resend',
      outcome: 'success',
      targetProfileId: profileId,
      details: { mode },
    });
    return json(200, { id: profileId, email, mode });
  }

  // Try type: 'invite' first; if GoTrue refuses it for an already-created
  // unconfirmed account, fall back to a magiclink to /account where the member
  // is prompted to set their password.
  let linkResult = await deps.db.auth.admin.generateLink({
    type: 'invite',
    email,
    options: { redirectTo },
  });
  if (linkResult.error && isEmailExistsError(linkResult.error)) {
    linkResult = await deps.db.auth.admin.generateLink({
      type: 'magiclink',
      email,
      options: { redirectTo },
    });
  }

  const actionLink = linkResult.data?.properties?.action_link;
  if (linkResult.error || !actionLink) {
    await audit(deps.db, {
      actorId: adminId,
      action: 'members.invite_resend',
      outcome: 'failure',
      targetProfileId: profileId,
      details: { mode, reason: linkResult.error?.code ?? 'unknown' },
    });
    throw new HttpError(502, 'invite_failed', 'Could not generate a new invite link');
  }

  await audit(deps.db, {
    actorId: adminId,
    action: 'members.invite_resend',
    outcome: 'success',
    targetProfileId: profileId,
    details: { mode },
  });
  return json(200, { id: profileId, email, mode, actionLink });
}

export async function inviteMember(event: HandlerEvent, deps: Deps) {
  const admin = await requireAdmin(event, deps.db, 'members.invite');
  const body = parseJsonBody(event);

  const action = body.action === undefined ? 'invite' : body.action;
  if (action !== 'invite' && action !== 'resend') {
    throw new HttpError(400, 'invalid_action', 'Unknown invite action');
  }
  const mode = parseDeliveryMode(body.mode);

  if (action === 'resend') {
    return resendInvite(admin.id, body, mode, deps);
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'invalid_email', 'Enter a valid email address');
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
  const redirectTo = `${deps.siteUrl}/account`;
  const userData = name ? { name } : undefined;

  let invitedUser: User | null = null;
  let actionLink: string | undefined;
  let inviteError: { code?: string; status?: number } | null = null;

  if (mode === 'email') {
    const { data, error } = await deps.db.auth.admin.inviteUserByEmail(email, { redirectTo, data: userData });
    invitedUser = data.user;
    inviteError = error;
  } else {
    const { data, error } = await deps.db.auth.admin.generateLink({
      type: 'invite',
      email,
      options: { redirectTo, data: userData },
    });
    invitedUser = data.user;
    actionLink = data.properties?.action_link;
    inviteError = error;
  }

  if (inviteError || !invitedUser || (mode === 'link' && !actionLink)) {
    const exists = isEmailExistsError(inviteError);
    await audit(deps.db, {
      actorId: admin.id,
      action: 'members.invite',
      outcome: exists ? 'conflict' : 'failure',
      details: { mode, reason: exists ? 'already_registered' : inviteError?.code ?? 'unknown' },
    });
    if (exists) throw new HttpError(409, 'already_registered', 'That email already has a website account');
    throw new HttpError(
      502,
      'invite_failed',
      mode === 'link' ? 'Could not generate an invite link' : 'The invitation could not be sent',
    );
  }

  // No auth trigger creates profiles in this project, so create one now so
  // admins can assign roles and enable chat before the first sign-in.
  const { error: profileError } = await deps.db
    .from('profiles')
    .upsert({ id: invitedUser.id, ...(name ? { name } : {}) }, { onConflict: 'id', ignoreDuplicates: true });

  await audit(deps.db, {
    actorId: admin.id,
    action: 'members.invite',
    outcome: 'success',
    targetProfileId: invitedUser.id,
    details: { mode, profileCreated: !profileError },
  });
  return json(201, {
    id: invitedUser.id,
    email,
    profileCreated: !profileError,
    mode,
    ...(actionLink ? { actionLink } : {}),
  });
}

export async function resetMemberPassword(event: HandlerEvent, deps: Deps) {
  const admin = await requireAdmin(event, deps.db, 'members.password_reset');
  const body = parseJsonBody(event);
  const profileId = requireUuid(body.profileId, 'profileId');
  const mode = parseDeliveryMode(body.mode);

  const { data: userData, error: userError } = await deps.db.auth.admin.getUserById(profileId);
  if (userError || !userData.user) {
    throw new HttpError(404, 'member_not_found', 'Member not found');
  }
  const email = userData.user.email;
  if (!email) {
    throw new HttpError(400, 'no_email', 'This member does not have an email address');
  }

  const redirectTo = `${deps.siteUrl}/reset-password`;

  if (mode === 'email') {
    const { error } = await deps.db.auth.resetPasswordForEmail(email, { redirectTo });
    if (error) {
      await audit(deps.db, {
        actorId: admin.id,
        action: 'members.password_reset',
        outcome: 'failure',
        targetProfileId: profileId,
        details: { mode, reason: error.code ?? 'unknown' },
      });
      throw new HttpError(502, 'password_reset_failed', 'Could not send the password reset email');
    }

    await audit(deps.db, {
      actorId: admin.id,
      action: 'members.password_reset',
      outcome: 'success',
      targetProfileId: profileId,
      details: { mode },
    });
    return json(200, { id: profileId, email, mode });
  }

  const { data, error } = await deps.db.auth.admin.generateLink({
    type: 'recovery',
    email,
    options: { redirectTo },
  });
  const actionLink = data?.properties?.action_link;
  if (error || !actionLink) {
    await audit(deps.db, {
      actorId: admin.id,
      action: 'members.password_reset',
      outcome: 'failure',
      targetProfileId: profileId,
      details: { mode, reason: error?.code ?? 'unknown' },
    });
    throw new HttpError(502, 'password_reset_failed', 'Could not generate a password reset link');
  }

  await audit(deps.db, {
    actorId: admin.id,
    action: 'members.password_reset',
    outcome: 'success',
    targetProfileId: profileId,
    details: { mode },
  });
  return json(200, { id: profileId, email, mode, actionLink });
}

export async function setServantRoles(event: HandlerEvent, deps: Deps) {
  const admin = await requireAdmin(event, deps.db, 'members.servant_roles');
  const body = parseJsonBody(event);
  const profileId = requireUuid(body.profileId, 'profileId');

  if (!Array.isArray(body.roles) || body.roles.some((r) => typeof r !== 'string')) {
    throw new HttpError(400, 'invalid_roles', 'roles must be a list of role names');
  }
  const unknown = body.roles.filter((r) => !SERVANT_ROLES.includes(r as string));
  if (unknown.length > 0) throw new HttpError(400, 'invalid_roles', 'Unknown servant role', { unknown });
  // Canonical order, no duplicates.
  const roles = SERVANT_ROLES.filter((r) => (body.roles as string[]).includes(r));

  const { data: before } = await deps.db.from('profiles').select('servant_roles').eq('id', profileId).maybeSingle();
  if (!before) throw new HttpError(404, 'profile_not_found', 'Member not found');

  const { error } = await deps.db.from('profiles').update({ servant_roles: roles }).eq('id', profileId);
  if (error) throw new HttpError(502, 'db_write_failed', 'Could not save roles');

  await audit(deps.db, {
    actorId: admin.id,
    action: 'members.servant_roles',
    outcome: 'success',
    targetProfileId: profileId,
    details: { before: before.servant_roles ?? [], after: roles },
  });
  return json(200, { profileId, servantRoles: roles });
}

const CALENDAR_ACCESS_VALUES = ['all', 'teen_only'] as const;
type CalendarAccess = (typeof CALENDAR_ACCESS_VALUES)[number];

export async function setCalendarAccess(event: HandlerEvent, deps: Deps) {
  const admin = await requireAdmin(event, deps.db, 'members.calendar_access');
  const body = parseJsonBody(event);
  const profileId = requireUuid(body.profileId, 'profileId');

  const rawAccess = body.calendarAccess;
  if (typeof rawAccess !== 'string' || !CALENDAR_ACCESS_VALUES.includes(rawAccess as CalendarAccess)) {
    throw new HttpError(400, 'invalid_calendar_access', 'calendarAccess must be all or teen_only');
  }
  const calendarAccess = rawAccess as CalendarAccess;

  const { data: before, error: readError } = await deps.db
    .from('profiles')
    .select('calendar_access')
    .eq('id', profileId)
    .maybeSingle();
  if (readError) throw new HttpError(502, 'db_read_failed', 'Could not load member');
  if (!before) throw new HttpError(404, 'profile_not_found', 'Member not found');

  const { error } = await deps.db.from('profiles').update({ calendar_access: calendarAccess }).eq('id', profileId);
  if (error) throw new HttpError(502, 'db_write_failed', 'Could not save calendar access');

  await audit(deps.db, {
    actorId: admin.id,
    action: 'members.calendar_access',
    outcome: 'success',
    targetProfileId: profileId,
    details: { before: before.calendar_access ?? 'all', after: calendarAccess },
  });
  return json(200, { profileId, calendarAccess });
}

interface DisableAccountResult {
  matrixDisabled: boolean;
  matrixDisableError: string | null;
  directoryUpdateError: string | null;
}

async function setManagedMatrixAccountLocked(
  deps: Deps,
  profileId: string,
  locked: boolean,
): Promise<{ matrixChanged: boolean; matrixError: string | null; targetMatrixUserId: string | null }> {
  const { data: matrixRow, error: matrixLookupError } = await deps.db
    .from('matrix_accounts')
    .select('id, matrix_user_id, origin, status')
    .eq('profile_id', profileId)
    .maybeSingle();

  if (matrixLookupError) {
    return { matrixChanged: false, matrixError: 'db_read_failed', targetMatrixUserId: null };
  }

  const eligible = locked
    ? matrixRow?.origin === 'provisioned' && (matrixRow.status === 'active' || matrixRow.status === 'disabled')
    : matrixRow?.origin === 'provisioned' && matrixRow.status === 'disabled';
  if (!matrixRow || !eligible) {
    return { matrixChanged: false, matrixError: null, targetMatrixUserId: null };
  }

  const targetStatus = locked ? 'disabled' : 'active';
  try {
    await deps.provisioner.setAccountLocked({
      profileId,
      userId: matrixRow.matrix_user_id,
      locked,
    });

    // Guard against a concurrent disable racing an enable: if Auth is banned
    // again after unlocking Matrix, re-lock Matrix instead of writing 'active'.
    if (!locked) {
      const { data: freshAuth, error: freshAuthError } = await deps.db.auth.admin.getUserById(profileId);
      if (freshAuthError || isUserBanned(freshAuth?.user, deps.now())) {
        try {
          await deps.provisioner.setAccountLocked({
            profileId,
            userId: matrixRow.matrix_user_id,
            locked: true,
          });
        } catch {
          // Best-effort re-lock; report failure so the caller knows state may need repair.
        }
        return {
          matrixChanged: false,
          matrixError: freshAuthError ? 'auth_recheck_failed' : 'concurrent_disable',
          targetMatrixUserId: matrixRow.matrix_user_id,
        };
      }
    }

    const { error: matrixDbError } = await deps.db
      .from('matrix_accounts')
      .update({ status: targetStatus, last_error_code: null, updated_at: deps.now().toISOString() })
      .eq('id', matrixRow.id);
    if (matrixDbError) {
      return { matrixChanged: false, matrixError: 'db_write_failed', targetMatrixUserId: matrixRow.matrix_user_id };
    }
    return { matrixChanged: true, matrixError: null, targetMatrixUserId: matrixRow.matrix_user_id };
  } catch (error) {
    const code = error instanceof ProvisionerError ? error.code : 'provisioner_error';
    return { matrixChanged: false, matrixError: code, targetMatrixUserId: matrixRow.matrix_user_id };
  }
}

async function disableUserAccount(
  deps: Deps,
  params: { actorId: string | null; profileId: string; reason: string; lastActivityAt?: string | null },
): Promise<DisableAccountResult> {
  const { actorId, profileId, reason, lastActivityAt = null } = params;

  const { error: banError } = await deps.db.auth.admin.updateUserById(profileId, {
    ban_duration: DISABLE_BAN_DURATION,
  });
  if (banError) {
    await audit(deps.db, {
      actorId,
      action: 'members.disable',
      outcome: 'failure',
      targetProfileId: profileId,
      details: { reason, error: banError.code ?? 'auth_ban_failed' },
    });
    throw new HttpError(502, 'disable_failed', 'Could not disable this account');
  }

  // Hide disabled members from the directory automatically.
  const { error: directoryError } = await deps.db
    .from('profiles')
    .update({ hidden_from_directory: true })
    .eq('id', profileId);
  const directoryUpdateError = directoryError ? (directoryError.code ?? 'db_write_failed') : null;

  // Also disable any active managed Matrix chat account.
  const {
    matrixChanged: matrixDisabled,
    matrixError: matrixDisableError,
    targetMatrixUserId,
  } = await setManagedMatrixAccountLocked(deps, profileId, true);

  const partialFailure = Boolean(directoryUpdateError || matrixDisableError);
  await audit(deps.db, {
    actorId,
    action: 'members.disable',
    outcome: partialFailure ? 'failure' : 'success',
    targetProfileId: profileId,
    targetMatrixUserId,
    details: {
      reason,
      authDisabled: true,
      ...(lastActivityAt ? { lastActivityAt } : {}),
      matrixDisabled,
      ...(matrixDisableError ? { matrixDisableError } : {}),
      ...(directoryUpdateError ? { directoryUpdateError } : {}),
    },
  });

  return { matrixDisabled, matrixDisableError, directoryUpdateError };
}

export async function setMemberStatus(event: HandlerEvent, deps: Deps) {
  const admin = await requireAdmin(event, deps.db, 'members.status');
  const body = parseJsonBody(event);
  const profileId = requireUuid(body.profileId, 'profileId');

  const action = body.action;
  if (action !== 'disable' && action !== 'enable') {
    throw new HttpError(400, 'invalid_action', 'action must be disable or enable');
  }

  const { data: userData, error: userError } = await deps.db.auth.admin.getUserById(profileId);
  if (userError || !userData.user) {
    throw new HttpError(404, 'member_not_found', 'Member not found');
  }

  if (action === 'disable') {
    if (profileId === admin.id) {
      throw new HttpError(409, 'cannot_disable_self', 'You cannot disable your own account');
    }
    const { data: profile, error: profileError } = await deps.db
      .from('profiles')
      .select('is_admin')
      .eq('id', profileId)
      .maybeSingle();
    if (profileError) throw new HttpError(502, 'db_read_failed', 'Could not load member');
    if (profile?.is_admin === true) {
      throw new HttpError(409, 'cannot_disable_admin', 'Website admins cannot be disabled here');
    }

    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 64) : 'manual';
    const result = await disableUserAccount(deps, {
      actorId: admin.id,
      profileId,
      reason,
      lastActivityAt: getLastActivityAt(userData.user),
    });
    return json(200, {
      profileId,
      isDisabled: true,
      matrixDisabled: result.matrixDisabled,
      ...(result.matrixDisableError ? { matrixDisableError: result.matrixDisableError } : {}),
      ...(result.directoryUpdateError ? { directoryUpdateError: result.directoryUpdateError } : {}),
    });
  }

  const { error: unbanError } = await deps.db.auth.admin.updateUserById(profileId, {
    ban_duration: 'none',
  });
  if (unbanError) {
    await audit(deps.db, {
      actorId: admin.id,
      action: 'members.enable',
      outcome: 'failure',
      targetProfileId: profileId,
      details: { error: unbanError.code ?? 'auth_unban_failed' },
    });
    throw new HttpError(502, 'enable_failed', 'Could not re-enable this account');
  }

  const { error: directoryError } = await deps.db
    .from('profiles')
    .update({ hidden_from_directory: false })
    .eq('id', profileId);
  const directoryUpdateError = directoryError ? (directoryError.code ?? 'db_write_failed') : null;

  // Also unlock any disabled managed Matrix chat account.
  const {
    matrixChanged: matrixEnabled,
    matrixError: matrixEnableError,
    targetMatrixUserId,
  } = await setManagedMatrixAccountLocked(deps, profileId, false);

  const partialFailure = Boolean(directoryUpdateError || matrixEnableError);
  await audit(deps.db, {
    actorId: admin.id,
    action: 'members.enable',
    outcome: partialFailure ? 'failure' : 'success',
    targetProfileId: profileId,
    targetMatrixUserId,
    details: {
      authEnabled: true,
      matrixEnabled,
      ...(matrixEnableError ? { matrixEnableError } : {}),
      ...(directoryUpdateError ? { directoryUpdateError } : {}),
    },
  });
  return json(200, {
    profileId,
    isDisabled: false,
    matrixEnabled,
    ...(matrixEnableError ? { matrixEnableError } : {}),
    ...(directoryUpdateError ? { directoryUpdateError } : {}),
  });
}

/**
 * Scheduled job: disables non-admin accounts that have not signed in (or never
 * signed in since being invited/created) for at least INACTIVITY_DAYS (90 days),
 * and reconciles unfinished Matrix-lock / directory-hide steps for already-banned
 * non-admin accounts.
 */
export async function disableInactiveAccounts(deps: Deps, { budgetMs = DEFAULT_SWEEP_BUDGET_MS } = {}) {
  const result = { checked: 0, disabled: 0, reconciled: 0, matrixDisabled: 0, failed: 0 };
  const now = deps.now();
  const stopAt = now.getTime() + budgetMs;

  const [authUsers, profilesResult, activeMatrixResult] = await Promise.all([
    listAllAuthUsers(deps),
    deps.db.from('profiles').select('id, is_admin, hidden_from_directory'),
    deps.db
      .from('matrix_accounts')
      .select('profile_id')
      .eq('origin', 'provisioned')
      .eq('status', 'active'),
  ]);
  if (profilesResult.error) throw new Error(`Could not read profiles: ${profilesResult.error.code}`);
  if (activeMatrixResult.error) throw new Error(`Could not read matrix_accounts: ${activeMatrixResult.error.code}`);

  const profilesById = new Map(profilesResult.data.map((p) => [p.id, p]));
  const activeMatrixProfileIds = new Set(activeMatrixResult.data.map((m) => m.profile_id));

  for (const user of authUsers) {
    if (deps.now().getTime() >= stopAt) break;
    result.checked++;

    const profile = profilesById.get(user.id);
    if (profile?.is_admin === true) continue;

    if (isUserBanned(user, now)) {
      // Reconcile unfinished disable steps (e.g. after a transient provisioner
      // or DB error) without touching the Auth ban.
      const needsDirectoryHide = Boolean(profile && profile.hidden_from_directory !== true);
      const needsMatrixLock = activeMatrixProfileIds.has(user.id);
      if (!needsDirectoryHide && !needsMatrixLock) continue;

      let directoryUpdateError: string | null = null;
      if (needsDirectoryHide) {
        const { error } = await deps.db
          .from('profiles')
          .update({ hidden_from_directory: true })
          .eq('id', user.id);
        if (error) directoryUpdateError = error.code ?? 'db_write_failed';
      }

      let matrixDisabled = false;
      let matrixDisableError: string | null = null;
      let targetMatrixUserId: string | null = null;
      if (needsMatrixLock) {
        const lockResult = await setManagedMatrixAccountLocked(deps, user.id, true);
        matrixDisabled = lockResult.matrixChanged;
        matrixDisableError = lockResult.matrixError;
        targetMatrixUserId = lockResult.targetMatrixUserId;
        if (matrixDisabled) result.matrixDisabled++;
      }

      const partialFailure = Boolean(directoryUpdateError || matrixDisableError);
      await audit(deps.db, {
        actorId: null,
        action: 'members.disable_reconcile',
        outcome: partialFailure ? 'failure' : 'success',
        targetProfileId: user.id,
        targetMatrixUserId,
        details: {
          matrixDisabled,
          ...(matrixDisableError ? { matrixDisableError } : {}),
          ...(directoryUpdateError ? { directoryUpdateError } : {}),
        },
      });
      if (partialFailure) {
        result.failed++;
      } else {
        result.reconciled++;
      }
      continue;
    }

    if (!isUserInactive(user, now)) continue;

    try {
      const outcome = await disableUserAccount(deps, {
        actorId: null,
        profileId: user.id,
        reason: 'inactivity_90d',
        lastActivityAt: getLastActivityAt(user),
      });
      result.disabled++;
      if (outcome.matrixDisabled) result.matrixDisabled++;
      if (outcome.matrixDisableError || outcome.directoryUpdateError) result.failed++;
    } catch {
      result.failed++;
    }
  }

  return result;
}
