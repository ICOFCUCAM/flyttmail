# services/delivery-worker/

Consumes the send queue and hands messages to transports; retries with jitter; dead letters.

- **Work package:** WPs 1.9, 2.1 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))
- **Prototype source to port:** `prototype/src/worker.ts` (send loop)
- **Status:** not started. Placeholder from the repository restructure (WP 0.7). A placeholder is not progress: see
  the engineering policy in the root `README.md`.
