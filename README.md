# Vibes Café — Digital Experience & Counter Ordering Demo

A full-stack café web platform with a customer-facing mobile menu & ordering flow, live Barista Kitchen Display System (KDS), Admin & Manager Hub, Supabase backend, and Netlify deployment.

## Architecture

- **Frontend (Netlify Static + Rewrites)**: Customer storefront (`/home`, `/menu`, `/about`, `/branches`, `/gallery`, `/contact`, `/reviews`), Barista KDS (`/worker`), Admin Hub (`/admin`), Login (`/login`), plus the small-business portfolio (`/portfolio`), printable quote (`/quote`), and outreach tracker (`/outreach`).
- **Backend (Supabase)**:
  - **Postgres + RLS**: `supabase/migrations/20261210000001_init_vibes_cafe.sql`
  - **Edge Function API**: `supabase/functions/vibes-api/index.ts` (proxied from `/api/*` via `netlify.toml`)
  - **Realtime**: Broadcasts new orders (`kds-orders` channel) directly to the Barista Counter Display.
- **Local Development Fallback (Express + SQLite)**: `server/app.js` and `server/seed.js` run locally on ports `3000` (Customer) and `3001` (Staff/Admin).

## Quick Start (Local)

```bash
npm install
npm run seed
npm start
```

- Customer Website: `https://vibes-cafe-demo.netlify.app/`
- Barista KDS: `[http://localhost:3001/worker](https://vibes-cafe-demo.netlify.app/worker`
- Admin Hub: `https://vibes-cafe-demo.netlify.app/admin`

## Demo Credentials

- **Admin**: `admin@vibescafe.com` / `admin@secure2026`
- **Barista**: `barista@vibescafe.com` / `barista@shift2026`
- **Customer**: `customer@vibescafe.com` / `customer123`

## Netlify Build

```bash
npm run build
```

Outputs static assets to `dist/` and routes `/api/*` to the Supabase Edge Function via `netlify.toml`.
