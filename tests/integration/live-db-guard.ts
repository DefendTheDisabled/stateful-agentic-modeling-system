export const LIVE_DB_CONFIRM_FLAG = '--i-understand-this-modifies-live-db';

export function requireLiveDbConfirmation(scriptName: string): void {
  if (process.argv.includes(LIVE_DB_CONFIRM_FLAG) || process.env.SAMS_ALLOW_LIVE_DB_INTEGRATION === '1') {
    return;
  }

  console.error(`${scriptName} can create or modify a real .state/sams.db database.`);
  console.error(`Re-run with ${LIVE_DB_CONFIRM_FLAG} only when you intentionally want to modify a live/test project DB.`);
  console.error('Do not run this script from the automated unit test suite. Use :memory: or temp DBs for tests.');
  process.exit(1);
}
