import { execSync } from 'node:child_process';
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';

/**
 * Runs once before the whole suite (in its own process, separate from the
 * test workers) to apply migrations to the dedicated test database. Never
 * touches DATABASE_URL — mirrors the cloudvision-whatsapp-saas reference
 * project's isolation suite, which never falls back to the dev database.
 */
export default async function globalSetup(): Promise<void> {
  loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

  const testDatabaseUrl = process.env.TEST_DATABASE_URL;
  if (!testDatabaseUrl) {
    throw new Error(
      'TEST_DATABASE_URL must be set to run the API integration suite (see .env.example). ' +
        'It never falls back to DATABASE_URL.',
    );
  }

  execSync('npm run prisma:migrate:deploy --workspace @cloudvision/database', {
    cwd: path.resolve(__dirname, '../../..'),
    env: { ...process.env, DATABASE_URL: testDatabaseUrl, DIRECT_DATABASE_URL: testDatabaseUrl },
    stdio: 'inherit',
  });
}
