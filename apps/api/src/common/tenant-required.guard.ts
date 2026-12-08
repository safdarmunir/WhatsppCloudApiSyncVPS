import { CanActivate, ConflictException, ExecutionContext, Injectable } from '@nestjs/common';
import type { RequestWithActor } from './session.guard';

/** Must run after SessionGuard. Blocks routes that need an active workspace. */
@Injectable()
export class TenantRequiredGuard implements CanActivate {
  public canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RequestWithActor>();
    if (!req.actor?.tenant) {
      throw new ConflictException('Select a workspace before performing this action.');
    }
    return true;
  }
}
