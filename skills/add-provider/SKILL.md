---
name: add-provider
description: Add a GPS provider, a routing provider, or a new provider kind to the OpenLights client.
---

# Providers

Registry: `src/client/app/providers/registry.ts` (`REQUIRED_PROVIDERS`, `providers.check()`).

## New GPS provider
1. Subclass `GpsProvider` in `src/client/app/providers/gps-providers.ts`: implement
   `start()`/`stop()`, call `this.emit(fix)` with `time: clock.now()` and `this.setStatus(...)`.
2. Register it in `loadProviders.ts` for a new `GPS_PROVIDER` value (add it to the
   `Options` type) – or from `src/client/debug/debug.ts` if it is debug-only.
3. Test it in section 5 with fake timers (TIME_SPEED is 10 in tests).

## New routing provider
Subclass `RoutingProvider` in `routing-providers.ts`; never throw on network
errors, fall back to `StraightRoutingProvider`.

## New provider kind
Add it to `ProviderMap` and `REQUIRED_PROVIDERS`, register it in `loadProviders()`;
`providers.check()` then refuses to start the app without it.
