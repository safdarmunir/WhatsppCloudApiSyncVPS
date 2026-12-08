import { SetMetadata } from '@nestjs/common';
import type { Permission } from '@cloudvision/shared';

export const PERMISSION_KEY = 'requiredPermission';

export const RequirePermission = (permission: Permission): MethodDecorator & ClassDecorator =>
  SetMetadata(PERMISSION_KEY, permission);
