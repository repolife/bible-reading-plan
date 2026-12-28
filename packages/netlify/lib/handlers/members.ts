import type { HandlerEvent } from '@netlify/functions';
import type { User } from '@supabase/supabase-js';
import { SERVANT_ROLES } from '../../../frontend/src/utils/servantRoles.js';
import { audit } from '../audit';
import { requireAdmin } from '../auth';
import type { Deps } from '../deps';
import { HttpError, json, parseJsonBody, requireUuid } from '../http';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

  const members = [...ids].map((id) => {
    const user = users.get(id);
    const profile = profiles.get(id);
    const link = matrix.get(id);
    return {
      id,
      email: user?.email ?? null,
      invitedAt: user?.invited_at ?? null,
      emailConfirmedAt: user?.email_confirmed_at ?? null,
      lastSignInAt: user?.last_sign_in_at ?? null,
      hasProfile: Boolean(profile),
      name: profile?.name ?? null,
      avatarUrl: profile?.avatar_url ?? null,
      servantRoles: profile?.servant_roles ?? [],
      isAdmin: profile?.is_admin === true,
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
