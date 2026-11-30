import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { prisma } from '../config/database';
import { UnauthorizedError, ForbiddenError } from './error.middleware';
import { UserRole } from '@prisma/client';

export interface JwtPayload {
  userId: string;
  email: string;
  role: UserRole;
  employeeId?: string;
  telegramId?: string;
}

// Extend Express Request to carry auth user
declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next(new UnauthorizedError('No token provided'));
  }

  const token = authHeader.split(' ')[1];
  let payload: JwtPayload;
  try {
    payload = jwt.verify(token, config.jwt.secret) as JwtPayload;
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      return next(new UnauthorizedError('Token expired'));
    }
    return next(new UnauthorizedError('Invalid token'));
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: { id: true, email: true, role: true, isActive: true, employeeId: true, telegramId: true },
    });
    if (!user || !user.isActive) {
      return next(new UnauthorizedError('User not found or inactive'));
    }
    // The database is authoritative so deactivation and role changes take effect
    // immediately, even while a previously issued access token is still valid.
    req.user = {
      userId: user.id,
      email: user.email,
      role: user.role,
      employeeId: user.employeeId ?? undefined,
      telegramId: user.telegramId ?? undefined,
    };
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      return next(new UnauthorizedError());
    }
    if (!roles.includes(req.user.role)) {
      return next(new ForbiddenError(`Role '${req.user.role}' is not allowed to access this resource`));
    }
    next();
  };
}

export const requireAdmin = requireRole(UserRole.ADMIN);
export const requireManager = requireRole(UserRole.ADMIN, UserRole.MANAGER);
