import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';

/**
 * Headers a reverse proxy adds when it forwards a request. Caddy's
 * reverse_proxy sets X-Forwarded-For/-Proto/-Host on every request, and the
 * production Caddyfile adds X-Real-IP. apps/worker's direct calls to
 * http://api:4100 send none of them.
 */
const PROXY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
] as const;

/**
 * Defence in depth for apps/api's worker-only /internal/* controllers.
 *
 * The real controls are elsewhere: Caddy refuses the /internal namespace on
 * both public hostnames, the web BFF refuses to forward to it, and
 * InternalWorkerGuard (which must always run after this guard) is the
 * authentication check. This guard only covers a later misconfiguration of
 * the edge: a request that was forwarded by a reverse proxy is answered with
 * the same 404 as an unknown route, so even a proxied caller holding the
 * worker secret gets no further and learns nothing about the route.
 *
 * It is NOT an authentication or network boundary. The absence of these
 * headers proves nothing about where a request came from — any client that
 * reaches the API directly can simply omit them — so passing this guard
 * grants nothing on its own.
 *
 * A guard rather than path-matching middleware: it is bound to the
 * controllers themselves, so it runs for exactly the handlers it protects,
 * whatever casing, encoding or prefix routed the request there, and it
 * cannot drift out of sync with a route pattern.
 */
@Injectable()
export class InternalRouteExposureGuard implements CanActivate {
  public canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (PROXY_HEADERS.some((name) => req.headers[name] !== undefined)) {
      // Same shape and message as Nest's own not-found handler.
      throw new NotFoundException(`Cannot ${req.method} ${req.originalUrl}`);
    }
    return true;
  }
}
