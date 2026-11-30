import { getRuntimeConfig } from './config.ts';
import { listenDemoServer } from './http.ts';
import { createPublicGuard, PublicConfigError } from './public-guard.ts';

let publicGuard;
try {
  publicGuard = createPublicGuard();
} catch (error) {
  console.error(error instanceof PublicConfigError ? error.message : 'SERVER_START_FAILED');
  process.exit(1);
}

if (!getRuntimeConfig().hasModelCredentials) {
  console.error('MISSING_MODEL_CREDENTIALS');
  process.exitCode = 1;
} else {
  try {
    const service = await listenDemoServer({ publicGuard });
    console.log(`ShopBot demo backend listening at ${service.baseUrl}`);
  } catch {
    console.error('SERVER_START_FAILED');
    process.exitCode = 1;
  }
}
