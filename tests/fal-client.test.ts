import { expect, it } from 'vitest';
import { falCall } from '../src/server/providers/fal/client.js';
import { ProviderTerminalError } from '../src/server/providers/types.js';

it('classifies a structured fal 422 content rejection without the fallback message', async () => {
  const response = Object.assign(new Error('Unprocessable Entity'), {
    status: 422,
    body: { detail: [{ type: 'content_policy_violation', msg: 'Input did not pass moderation.' }] },
  });
  const call = falCall('submit', async () => { throw response; });
  await expect(call).rejects.toBeInstanceOf(ProviderTerminalError);
  await expect(call).rejects.toMatchObject({ code: 'content_rejected', confirmedNoCharge: false });
});
