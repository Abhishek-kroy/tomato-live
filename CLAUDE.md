# tomato-live

Order dispatch and live rider tracking backend for India AI Open Round 2 (SWE Backend · Build). Full brief: `BRIEF.md` (local only, not committed). Deadline Sun 27 Dec 2026, 11:59 PM IST.

## Tech stack
- Node.js 22 + TypeScript, Fastify (OpenAPI at `/docs`), Zod validation
- Postgres (orders, users, payments, offers), Redis (GEO rider locations, dispatch queue, pub/sub for tracking)
- Dispatch runs in a queue-driven worker, never in the HTTP request
- Live tracking over SSE at `GET /api/orders/:id/track`
- Gemini for `POST /api/support/ask`, with multi-key failover and a no-AI grounded fallback
- Deployed on Render (app + bundled Redis) with Neon Postgres, all free tiers

## How to run
```
npm install
npm run dev        # API + worker on http://localhost:3000
```
Needs `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET`, `EVAL_HOOKS_ENABLED`, `GEMINI_API_KEYS` in `.env` (see `.env.example`).

## How to test
```
npm test           # vitest: unit + integration (dispatch races need Postgres + Redis running)
```

## Project-specific conventions
- Test-hook routes and JSON shapes in `BRIEF.md` ("Required contract", "Test hooks") must match exactly; never rename them.
- Every error response uses the one shared error format.
- Order status changes go only through the state-machine module.
- Commit messages and PRs carry no Claude/Anthropic attribution. Commit in small steps: the graders read the history.
- The user must be able to explain every line in the walkthrough: keep code plain, no clever abstractions.
