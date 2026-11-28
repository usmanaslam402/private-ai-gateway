# private-ai-gateway

A gateway that sits in front of self-hosted language model servers. Teams call one endpoint with an API key, and the gateway decides which GPU machine handles the request.

## What it does

- Checks the API key on every request.
- Limits each key with a token bucket, 60 requests per minute by default, and answers 429 when a key is over.
- Sends a request to the healthy backend serving that model with the fewest requests in flight.
- Retries on the next backend when one fails. After three straight failures a backend is skipped for ten seconds, then tried again.
- Counts requests and prompt size per key, available at `/v1/usage`.

Prompts stay inside your network, which is the point of running models privately. The gateway doesn't log message content.

## Run it

```
npm start
curl localhost:8080/v1/chat -H "authorization: Bearer dev-key" \
  -d '{"model":"llama-3-8b","messages":[{"role":"user","content":"hello"}]}'
```

The bundled backends only echo the last message back. To use real models, change the `handler` functions in `src/main.js` to call your own inference servers. Set `API_KEYS` to a comma-separated list for anything beyond a local test.

## Tests

```
npm test
```

Node 20 or later, no dependencies. Rate limits and usage counts live in memory, so they reset on restart and aren't shared between gateway instances.

## License

MIT
