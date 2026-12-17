import { app } from '@azure/functions';
import { createAzurePlatform } from '../shared/platform/azure/index.js';
import { azureApiConfiguration } from './config.js';
import { createAzureApi } from './http.js';
import { publishApplicationEvents } from '../shared/platform/application-events.js';

const platform = await createAzurePlatform(azureApiConfiguration());
const handle = createAzureApi({ platform, origin: process.env.APPLICATION_ORIGIN });

app.http('platform-api', {
  route: '{*path}',
  authLevel: 'anonymous',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  handler: handle,
});
if (platform.realtime)
  app.timer('application-events', {
    schedule: '*/5 * * * * *',
    runOnStartup: false,
    useMonitor: true,
    handler: () =>
      publishApplicationEvents({
        outbox: platform.applicationEvents,
        realtime: platform.realtime,
      }),
  });
if (platform.files)
  app.timer('discussion-file-cleanup', {
    schedule: '0 */5 * * * *',
    runOnStartup: false,
    useMonitor: true,
    handler: () => platform.files.cleanup(),
  });
app.hook.appTerminate(async () => {
  await platform.close();
});
