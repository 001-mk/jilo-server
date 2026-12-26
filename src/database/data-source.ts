import { DataSource } from 'typeorm';
import { configuration } from '../config/configuration.js';
import { cliDns } from './cli-dns.js';
import { typeOrmOptions } from './typeorm.config.js';

try {
  process.loadEnvFile();
} catch {
  // No .env file: use the real environment.
}

/** Used by the TypeORM CLI: npm run migration:generate / migration:run. */
const options = typeOrmOptions(configuration().postgres);
export default new DataSource(await cliDns(options, process.env.NEON_CLI_DNS_FALLBACK === 'true'));
