import { createHmac, timingSafeEqual } from 'node:crypto';
import { CanActivate, createParamDecorator, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

const REQUIRED_PERMISSIONS = 'required-permissions';

export type EditorActor = { sub: string; permissions: string[]; role?: string };

export const RequirePermissions = (...permissions: string[]) => SetMetadata(REQUIRED_PERMISSIONS, permissions);
export const CurrentEditorActor = createParamDecorator((_data: unknown, context: ExecutionContext): EditorActor =>
  context.switchToHttp().getRequest<{ user: EditorActor }>().user);

@Injectable()
export class EditorAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[]>(REQUIRED_PERMISSIONS, [
      context.getHandler(), context.getClass(),
    ]) ?? [];
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: EditorActor;
    }>();
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) throw new UnauthorizedException('A signed editor JWT is required.');
    const claims = verifyEditorToken(authorization.slice(7), process.env.JWT_SECRET);
    const permissions = new Set(claims.permissions);
    if (claims.role === 'Admin') {
      for (const permission of ['geometry.edit', 'config.edit', 'layout.edit', 'layout.publish', 'import.confirm']) {
        permissions.add(permission);
      }
    } else if (claims.role === 'Facility Manager') {
      for (const permission of ['layout.edit', 'layout.publish', 'import.confirm']) permissions.add(permission);
    }
    request.user = { ...claims, permissions: [...permissions] };
    if (required.some((permission) => !permissions.has(permission))) {
      throw new ForbiddenException({ code: 'EDITOR_PERMISSION_REQUIRED', message: `Missing permission: ${required.find((permission) => !permissions.has(permission))}` });
    }
    return true;
  }
}

function verifyEditorToken(token: string, secret = ''): EditorActor {
  if (!secret || !token || token.length > 8192) throw new UnauthorizedException('Editor JWT configuration is unavailable.');
  const parts = token.split('.');
  if (parts.length !== 3) throw new UnauthorizedException('Editor JWT is malformed.');
  let header: { alg?: string };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as { alg?: string };
    payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new UnauthorizedException('Editor JWT is malformed.');
  }
  if (header.alg !== 'HS256') throw new UnauthorizedException('Editor JWT algorithm is not allowed.');
  const expected = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  let actual: Buffer;
  try { actual = Buffer.from(parts[2]!, 'base64url'); } catch { throw new UnauthorizedException('Editor JWT signature is malformed.'); }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new UnauthorizedException('Editor JWT signature is invalid.');
  }
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now || (typeof payload.nbf === 'number' && payload.nbf > now)) {
    throw new UnauthorizedException('Editor JWT is expired or not active.');
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 200) {
    throw new UnauthorizedException('Editor JWT subject is required.');
  }
  const permissions = Array.isArray(payload.permissions)
    ? payload.permissions.filter((value): value is string => typeof value === 'string')
    : typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter(Boolean) : [];
  return {
    sub: payload.sub,
    permissions,
    ...(typeof payload.role === 'string' ? { role: payload.role } : {}),
  };
}
