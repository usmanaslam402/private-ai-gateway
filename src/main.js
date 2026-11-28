// Demo server. Replace the echo backends with calls to your own model servers
// (for example a local llama.cpp or vLLM endpoint).
import { createGateway, Router } from './gateway.js';

const echo = (name, models) => ({
  name,
  models,
  handler: async (req) => ({ text: `[${name}] ${req.messages.at(-1).content}` }),
});

const router = new Router([
  echo('gpu-1', ['llama-3-8b']),
  echo('gpu-2', ['llama-3-8b', 'mistral-7b']),
]);

const keys = new Set((process.env.API_KEYS ?? 'dev-key').split(','));
const port = process.env.PORT ?? 8080;
createGateway({ keys, router, ratePerMin: 60 }).listen(port, () => {
  console.log(`gateway on :${port}`);
});
