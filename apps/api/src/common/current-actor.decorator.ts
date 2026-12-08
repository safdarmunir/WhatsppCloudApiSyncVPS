import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { RequestActor } from '@cloudvision/shared';
import type { RequestWithActor } from './session.guard';

export const CurrentActor = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): RequestActor => {
    const req = ctx.switchToHttp().getRequest<RequestWithActor>();
    if (!req.actor) {
      throw new Error('CurrentActor used on a route without SessionGuard applied.');
    }
    return req.actor;
  },
);
