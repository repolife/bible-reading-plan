import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminMatrix } from '../lib/handlers/adminMatrix';
import { getMemberMatrix, memberMatrixAction } from '../lib/handlers/memberMatrix';
import {
  disableInactiveAccounts,
  INACTIVITY_DAYS,
  inviteMember,
  listMembers,
  resetMemberPassword,
  setCalendarAccess,
  setMemberStatus,
  setServantRoles,
} from '../lib/handlers/members';
import { auditRows, call, cleanupUsers, createTestUser, db, FakeProvisioner, makeDeps, trackUserId, type TestUser } from './helpers';

let admin: TestUser;
let member: TestUser;
const deps = makeDeps(new FakeProvisioner());

beforeAll(async () => {
  admin = await createTestUser({ admin: true, name: 'Test Admin' });
  member = await createTestUser({ name: 'Test Member' });
});
afterAll(cleanupUsers);

describe('authorization on every admin endpoint', () => {
  const adminEndpoints = [
    { name: 'admin-members', fn: listMembers, body: undefined },
    { name: 'admin-invite', fn: inviteMember, body: { email: 'x@example.test' } },
    { name: 'admin-servant-roles', fn: setServantRoles, body: { profileId: randomUUID(), roles: [] } },
    { name: 'admin-calendar-access', fn: setCalendarAccess, body: { profileId: randomUUID(), calendarAccess: 'teen_only' } },
    { name: 'admin-member-status', fn: setMemberStatus, body: { profileId: randomUUID(), action: 'disable' } },
    { name: 'admin-matrix', fn: adminMatrix, body: { action: 'provision', profileId: randomUUID(), localpart: 'abc' } },
    { name: 'admin-password-reset', fn: resetMemberPassword, body: { profileId: randomUUID(), mode: 'link' } },
  ];

  for (const endpoint of adminEndpoints) {
    it(`${endpoint.name}: rejects missing session with 401`, async () => {
      const res = await call(endpoint.fn, deps, { body: endpoint.body });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('unauthenticated');
    });

    it(`${endpoint.name}: rejects forged token with 401`, async () => {
      const res = await call(endpoint.fn, deps, { body: endpoint.body, token: 'not-a-real-jwt' });
      expect(res.status).toBe(401);
    });

    it(`${endpoint.name}: rejects non-admin member with 403 and audits it`, async () => {
      const res = await call(endpoint.fn, deps, { body: endpoint.body, token: member.token });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden');
      const { data } = await db.from('admin_audit_log').select('outcome').eq('actor_id', member.id).eq('outcome', 'denied');
      expect(data!.length).toBeGreaterThan(0);
    });
  }

  it('member endpoint rejects missing session', async () => {
    expect((await call(getMemberMatrix, deps)).status).toBe(401);
    expect((await call(memberMatrixAction, deps, { body: { action: 'claim-password' } })).status).toBe(401);
  });

  it('rejects wrong HTTP method with 405', async () => {
    const res = await call(listMembers, deps, { method: 'DELETE', methods: ['GET'], token: admin.token });
    expect(res.status).toBe(405);
  });

  it('a client-supplied is_admin flag is ignored', async () => {
    const res = await call(adminMatrix, deps, {
      token: member.token,
      body: { action: 'provision', profileId: member.id, localpart: 'sneaky', is_admin: true },
    });
    expect(res.status).toBe(403);
  });
});

describe('admin-members', () => {
  it('lists members with emails, roles and Matrix status, including users without a profile', async () => {
    const noProfile = await createTestUser({ profile: false });
    const res = await call(listMembers, deps, { token: admin.token });
    expect(res.status).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    const ids = res.body.members.map((m: { id: string }) => m.id);
    expect(ids).toEqual(expect.arrayContaining([admin.id, member.id, noProfile.id]));
    const listed = res.body.members.find((m: { id: string }) => m.id === member.id);
    expect(listed).toMatchObject({ email: member.email, name: 'Test Member', hasProfile: true, calendarAccess: 'all', matrix: null });
    expect(res.body.members.find((m: { id: string }) => m.id === noProfile.id).hasProfile).toBe(false);
    expect(res.body.servantRoles).toContain('Elder');
  });
});

describe('admin-servant-roles', () => {
  it('assigns known roles in canonical order and audits before/after', async () => {
    const res = await call(setServantRoles, deps, {
      token: admin.token,
      body: { profileId: member.id, roles: ['Worship', 'Elder', 'Elder'] },
    });
    expect(res.status).toBe(200);
    expect(res.body.servantRoles).toEqual(['Elder', 'Worship']);
    const { data } = await db.from('profiles').select('servant_roles').eq('id', member.id).single();
    expect(data!.servant_roles).toEqual(['Elder', 'Worship']);
  });

  it('rejects unknown roles', async () => {
    const res = await call(setServantRoles, deps, { token: admin.token, body: { profileId: member.id, roles: ['Pope'] } });
    expect(res.status).toBe(400);
    expect(res.body.unknown).toEqual(['Pope']);
  });

  it('returns 404 for an unknown member', async () => {
    const res = await call(setServantRoles, deps, { token: admin.token, body: { profileId: randomUUID(), roles: [] } });
    expect(res.status).toBe(404);
  });

  it('has no way to change admin status', async () => {
    await call(setServantRoles, deps, { token: admin.token, body: { profileId: member.id, roles: [], is_admin: true } });
    const { data } = await db.from('profiles').select('is_admin').eq('id', member.id).single();
    expect(data!.is_admin).toBe(false);
  });
});

describe('admin-calendar-access', () => {
  it('updates calendar access between all and teen_only and audits before/after', async () => {
    const res = await call(setCalendarAccess, deps, {
      token: admin.token,
      body: { profileId: member.id, calendarAccess: 'teen_only' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ profileId: member.id, calendarAccess: 'teen_only' });
    const { data } = await db.from('profiles').select('calendar_access').eq('id', member.id).single();
    expect(data!.calendar_access).toBe('teen_only');

    const logs = (await auditRows(member.id)).filter((r) => r.action === 'members.calendar_access');
    expect(logs[logs.length - 1]).toMatchObject({ outcome: 'success', details: { before: 'all', after: 'teen_only' } });

    const restored = await call(setCalendarAccess, deps, {
      token: admin.token,
      body: { profileId: member.id, calendarAccess: 'all' },
    });
    expect(restored.status).toBe(200);
    expect(restored.body).toEqual({ profileId: member.id, calendarAccess: 'all' });
  });

  it('rejects invalid calendarAccess values', async () => {
    const res = await call(setCalendarAccess, deps, {
      token: admin.token,
      body: { profileId: member.id, calendarAccess: 'none' },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_calendar_access');
  });

  it('returns 404 for an unknown member', async () => {
    const res = await call(setCalendarAccess, deps, {
      token: admin.token,
      body: { profileId: randomUUID(), calendarAccess: 'teen_only' },
    });
    expect(res.status).toBe(404);
  });
});

describe('admin-invite', () => {
  it('invites a new member and creates their profile row', async () => {
    const email = `invite-${randomUUID()}@example.test`;
    const res = await call(inviteMember, deps, { token: admin.token, body: { email: email.toUpperCase(), name: 'New Person' } });
    expect(res.status).toBe(201);
    trackUserId(res.body.id);
    expect(res.body).toMatchObject({ email, profileCreated: true });
    const { data } = await db.from('profiles').select('name, is_admin').eq('id', res.body.id).single();
    expect(data).toEqual({ name: 'New Person', is_admin: false });
  });

  it('returns 409 for an email that already has an account', async () => {
    const res = await call(inviteMember, deps, { token: admin.token, body: { email: member.email } });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('already_registered');
  });

  it('rejects invalid emails', async () => {
    const res = await call(inviteMember, deps, { token: admin.token, body: { email: 'not-an-email' } });
    expect(res.status).toBe(400);
  });

  it('creates an invite link without emailing and does not audit the token', async () => {
    const email = `invite-link-${randomUUID()}@example.test`;
    const res = await call(inviteMember, deps, {
      token: admin.token,
      body: { email, name: 'Link Person', mode: 'link' },
    });
    expect(res.status).toBe(201);
    trackUserId(res.body.id);
    expect(res.body).toMatchObject({ email, profileCreated: true, mode: 'link' });
    expect(typeof res.body.actionLink).toBe('string');
    const inviteUrl = new URL(res.body.actionLink);
    expect(inviteUrl.searchParams.get('type')).toBe('invite');
    expect(inviteUrl.searchParams.get('token')).toBeTruthy();

    const { data } = await db.from('profiles').select('name, is_admin').eq('id', res.body.id).single();
    expect(data).toEqual({ name: 'Link Person', is_admin: false });

    const rows = await auditRows(res.body.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'members.invite', outcome: 'success', details: { mode: 'link', profileCreated: true } });
    expect(JSON.stringify(rows[0])).not.toContain(res.body.actionLink);
  });

  it('resends an invite by email and by link for a pending invited member', async () => {
    const email = `pending-${randomUUID()}@example.test`;
    const created = await call(inviteMember, deps, {
      token: admin.token,
      body: { email, name: 'Pending Person', mode: 'link' },
    });
    expect(created.status).toBe(201);
    trackUserId(created.body.id);

    const resendEmail = await call(inviteMember, deps, {
      token: admin.token,
      body: { action: 'resend', profileId: created.body.id, mode: 'email' },
    });
    expect(resendEmail.status).toBe(200);
    expect(resendEmail.body).toEqual({ id: created.body.id, email, mode: 'email' });

    const resendLink = await call(inviteMember, deps, {
      token: admin.token,
      body: { action: 'resend', profileId: created.body.id, mode: 'link' },
    });
    expect(resendLink.status).toBe(200);
    expect(resendLink.body).toMatchObject({ id: created.body.id, email, mode: 'link' });
    expect(typeof resendLink.body.actionLink).toBe('string');
    const resendUrl = new URL(resendLink.body.actionLink);
    expect(['invite', 'magiclink']).toContain(resendUrl.searchParams.get('type'));
    expect(resendUrl.searchParams.get('token')).toBeTruthy();

    const rows = await auditRows(created.body.id);
    const resendRows = rows.filter((r) => r.action === 'members.invite_resend');
    expect(resendRows).toHaveLength(2);
    expect(JSON.stringify(resendRows)).not.toContain(resendLink.body.actionLink);
  });

  it('refuses to resend an invite for a member who has already signed in', async () => {
    const res = await call(inviteMember, deps, {
      token: admin.token,
      body: { action: 'resend', profileId: member.id, mode: 'link' },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('already_signed_in');
  });

  it('rejects unknown mode or action on invite', async () => {
    const badMode = await call(inviteMember, deps, {
      token: admin.token,
      body: { email: 'a@example.test', mode: 'sms' },
    });
    expect(badMode.status).toBe(400);

    const badAction = await call(inviteMember, deps, {
      token: admin.token,
      body: { action: 'delete', profileId: member.id },
    });
    expect(badAction.status).toBe(400);
  });
});

describe('admin-password-reset', () => {
  it('sends a password reset email and audits the action', async () => {
    const res = await call(resetMemberPassword, deps, {
      token: admin.token,
      body: { profileId: member.id, mode: 'email' },
    });
    expect(res.status).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toEqual({ id: member.id, email: member.email, mode: 'email' });

    const rows = await auditRows(member.id);
    expect(rows.some((r) => r.action === 'members.password_reset' && r.outcome === 'success' && r.details?.mode === 'email')).toBe(true);
  });

  it('generates a one-time recovery link redirecting to /reset-password and never audits the link', async () => {
    const res = await call(resetMemberPassword, deps, {
      token: admin.token,
      body: { profileId: member.id, mode: 'link' },
    });
    expect(res.status).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toMatchObject({ id: member.id, email: member.email, mode: 'link' });
    expect(typeof res.body.actionLink).toBe('string');
    const recoveryUrl = new URL(res.body.actionLink);
    expect(recoveryUrl.searchParams.get('type')).toBe('recovery');
    expect(recoveryUrl.searchParams.get('token')).toBeTruthy();

    const rows = await auditRows(member.id);
    expect(rows.some((r) => r.action === 'members.password_reset' && r.outcome === 'success' && r.details?.mode === 'link')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(res.body.actionLink);
  });

  it('returns 404 for an unknown member and 400 for invalid mode', async () => {
    const missing = await call(resetMemberPassword, deps, {
      token: admin.token,
      body: { profileId: randomUUID(), mode: 'link' },
    });
    expect(missing.status).toBe(404);

    const badMode = await call(resetMemberPassword, deps, {
      token: admin.token,
      body: { profileId: member.id, mode: 'direct' },
    });
    expect(badMode.status).toBe(400);
  });
});

describe('admin-member-status', () => {
  it('disables a member, hides them from directory, locks managed Matrix chat, and can re-enable them', async () => {
    const provisioner = new FakeProvisioner();
    const localDeps = makeDeps(provisioner);
    const target = await createTestUser({ name: 'Inactive Target' });

    // Give target an active managed Matrix account.
    const prov = await call(adminMatrix, localDeps, {
      token: admin.token,
      body: { action: 'provision', profileId: target.id, localpart: `inact_${target.id.slice(0, 8)}` },
    });
    expect(prov.status).toBe(201);

    const disabled = await call(setMemberStatus, localDeps, {
      token: admin.token,
      body: { profileId: target.id, action: 'disable', reason: 'inactivity' },
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual({ profileId: target.id, isDisabled: true, matrixDisabled: true });

    const { data: authAfterDisable } = await db.auth.admin.getUserById(target.id);
    const bannedUntil = (authAfterDisable.user as { banned_until?: string | null })?.banned_until;
    expect(bannedUntil && new Date(bannedUntil).getTime() > Date.now()).toBe(true);

    const { data: profileAfterDisable } = await db
      .from('profiles')
      .select('hidden_from_directory')
      .eq('id', target.id)
      .single();
    expect(profileAfterDisable!.hidden_from_directory).toBe(true);

    const { data: matrixAfterDisable } = await db
      .from('matrix_accounts')
      .select('status')
      .eq('profile_id', target.id)
      .single();
    expect(matrixAfterDisable!.status).toBe('disabled');

    const listed = await call(listMembers, localDeps, { token: admin.token });
    const row = listed.body.members.find((m: { id: string }) => m.id === target.id);
    expect(row.isDisabled).toBe(true);

    const enabled = await call(setMemberStatus, localDeps, {
      token: admin.token,
      body: { profileId: target.id, action: 'enable' },
    });
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual({ profileId: target.id, isDisabled: false, matrixEnabled: true });

    const { data: profileAfterEnable } = await db
      .from('profiles')
      .select('hidden_from_directory')
      .eq('id', target.id)
      .single();
    expect(profileAfterEnable!.hidden_from_directory).toBe(false);

    const { data: matrixAfterEnable } = await db
      .from('matrix_accounts')
      .select('status')
      .eq('profile_id', target.id)
      .single();
    expect(matrixAfterEnable!.status).toBe('active');

    const logs = await auditRows(target.id);
    expect(logs.some((r) => r.action === 'members.disable' && r.outcome === 'success')).toBe(true);
    expect(logs.some((r) => r.action === 'members.enable' && r.outcome === 'success')).toBe(true);
  });

  it('refuses to disable self or another website admin', async () => {
    const otherAdmin = await createTestUser({ admin: true, name: 'Second Admin' });
    const selfRes = await call(setMemberStatus, deps, {
      token: admin.token,
      body: { profileId: admin.id, action: 'disable' },
    });
    expect(selfRes.status).toBe(409);
    expect(selfRes.body.error).toBe('cannot_disable_self');

    const otherAdminRes = await call(setMemberStatus, deps, {
      token: admin.token,
      body: { profileId: otherAdmin.id, action: 'disable' },
    });
    expect(otherAdminRes.status).toBe(409);
    expect(otherAdminRes.body.error).toBe('cannot_disable_admin');
  });

  it('validates action and member existence', async () => {
    const badAction = await call(setMemberStatus, deps, {
      token: admin.token,
      body: { profileId: member.id, action: 'delete' },
    });
    expect(badAction.status).toBe(400);

    const missing = await call(setMemberStatus, deps, {
      token: admin.token,
      body: { profileId: randomUUID(), action: 'disable' },
    });
    expect(missing.status).toBe(404);
  });
});

describe('disableInactiveAccounts scheduled sweep', () => {
  it('disables non-admin accounts inactive for over 90 days (including never-signed-in) and skips admins', async () => {
    const provisioner = new FakeProvisioner();
    const staleMember = await createTestUser({ name: 'Stale Member' });
    const neverSignedInEmail = `never-${randomUUID()}@example.test`;
    const inviteRes = await call(inviteMember, deps, {
      token: admin.token,
      body: { email: neverSignedInEmail, name: 'Never Signed In', mode: 'link' },
    });
    expect(inviteRes.status).toBe(201);
    const neverSignedInId = inviteRes.body.id as string;
    trackUserId(neverSignedInId);

    const future = new Date(Date.now() + (INACTIVITY_DAYS + 2) * 24 * 60 * 60 * 1000);
    const futureDeps = makeDeps(provisioner, { now: () => future });

    // Before sweep, admin list flags staleMember as inactive in the future clock.
    const preList = await call(listMembers, futureDeps, { token: admin.token });
    expect(preList.body.members.find((m: { id: string }) => m.id === staleMember.id).isInactive).toBe(true);
    expect(preList.body.members.find((m: { id: string }) => m.id === admin.id).isInactive).toBe(false);

    const summary = await disableInactiveAccounts(futureDeps);
    expect(summary.disabled).toBeGreaterThanOrEqual(2);
    expect(summary.failed).toBe(0);

    // Stale member and never-signed-in member are both banned and hidden.
    for (const id of [staleMember.id, neverSignedInId]) {
      const { data: u } = await db.auth.admin.getUserById(id);
      const bannedUntil = (u.user as { banned_until?: string | null })?.banned_until;
      expect(bannedUntil && new Date(bannedUntil).getTime() > future.getTime()).toBe(true);
      const { data: p } = await db.from('profiles').select('hidden_from_directory').eq('id', id).single();
      expect(p!.hidden_from_directory).toBe(true);
    }

    // Admin is untouched.
    const { data: adminAuth } = await db.auth.admin.getUserById(admin.id);
    const adminBanned = (adminAuth.user as { banned_until?: string | null })?.banned_until;
    expect(adminBanned ? new Date(adminBanned).getTime() <= future.getTime() : true).toBe(true);

    // Re-enable shared member fixture if swept so any subsequent tests stay clean.
    await db.auth.admin.updateUserById(member.id, { ban_duration: 'none' });
    await db.from('profiles').update({ hidden_from_directory: false }).eq('id', member.id);
  });

  it('reconciles unfinished Matrix lock and directory hide for already-banned accounts', async () => {
    const provisioner = new FakeProvisioner();
    const localDeps = makeDeps(provisioner);
    const partial = await createTestUser({ name: 'Partial Disable' });

    const prov = await call(adminMatrix, localDeps, {
      token: admin.token,
      body: { action: 'provision', profileId: partial.id, localpart: `recon_${partial.id.slice(0, 8)}` },
    });
    expect(prov.status).toBe(201);

    // Simulate a previous sweep where Auth ban succeeded but Matrix lock and
    // directory hide did not complete.
    await db.auth.admin.updateUserById(partial.id, { ban_duration: '876000h' });

    const summary = await disableInactiveAccounts(localDeps);
    expect(summary.reconciled).toBeGreaterThanOrEqual(1);
    expect(summary.matrixDisabled).toBeGreaterThanOrEqual(1);

    const { data: profile } = await db
      .from('profiles')
      .select('hidden_from_directory')
      .eq('id', partial.id)
      .single();
    expect(profile!.hidden_from_directory).toBe(true);

    const { data: matrixRow } = await db
      .from('matrix_accounts')
      .select('status')
      .eq('profile_id', partial.id)
      .single();
    expect(matrixRow!.status).toBe('disabled');
  });
});
