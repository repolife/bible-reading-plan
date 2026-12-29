import type { Config } from '@netlify/functions';
import { loadDeps } from '../lib/deps';
import { disableInactiveAccounts } from '../lib/handlers/members';

// Automatically disables non-admin accounts that have been inactive for 90 days.
// Scheduled functions run only on the published production deploy.
export default async () => {
  const result = await disableInactiveAccounts(loadDeps());
  // Counts only; never emails or names.
  if (result.disabled || result.reconciled || result.failed) {
    console.log('disable-inactive-accounts', JSON.stringify(result));
  }
  return new Response(null, { status: 204 });
};

export const config: Config = {
  schedule: '0 9 * * *',
};
