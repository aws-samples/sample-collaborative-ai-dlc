import { PlatformError, requireCapabilities } from './contracts.js';

/**
 * Selected-provider imports are lazy. Importing Azure/local composition must
 * not initialize AWS credential providers or cloud clients.
 */
export async function createPlatform({ provider = 'aws', required = [], ...options } = {}) {
  let platform;
  if (provider === 'aws') {
    const { createAwsPlatform } = await import('./aws.js');
    platform = createAwsPlatform(options);
  } else if (provider === 'azure') {
    const { createAzurePlatform } = await import('./azure/index.js');
    platform = await createAzurePlatform(options);
  } else if (provider === 'local') {
    const { createPostgresPlatform } = await import('./postgres/index.js');
    platform = await createPostgresPlatform({ ...options, provider });
  } else {
    throw new PlatformError('UNKNOWN_PLATFORM', `Unsupported platform provider: ${provider}`);
  }
  try {
    return requireCapabilities(platform, required);
  } catch (error) {
    await platform.close?.();
    throw error;
  }
}
