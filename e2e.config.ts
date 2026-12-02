import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

import { readStartModel } from './dashboard/lib/model-settings.ts';

const port = Number(process.env.E2E_PORT ?? 4315);

const commandCode = createOpenAICompatible({
  name: 'commandcode',
  baseURL: 'https://api.commandcode.ai/provider/v1',
  supportsStructuredOutputs: true,
  apiKey: process.env.COMMANDCODE_API_KEY ?? process.env.CMD_API_KEY,
});

const configuredModel = readStartModel();
const chatModelId = configuredModel.startsWith('commandcode/')
  ? configuredModel.slice('commandcode/'.length)
  : configuredModel;

export default {
  workers: 1,
  targets: [
    {
      engine: web(),
      app: {
        url: process.env.APP_URL ?? `http://127.0.0.1:${port}/control/`,
        command: {
          executable: 'node',
          args: ['dashboard/tests/start-server.ts'],
          env: { PORT: String(port) },
          log: '.e2e/logs/app.log',
        },
      },
    },
  ],
  agents: {
    default: {
      model: commandCode.chatModel(chatModelId),
    },
  },
} satisfies E2EConfig;
