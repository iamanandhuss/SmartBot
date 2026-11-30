import { Request, Response, NextFunction } from 'express';
import { validationResult } from 'express-validator';
import { ValidationError } from './error.middleware';

/**
 * Run after express-validator chains. If errors exist, throw a ValidationError.
 */
export function validate(req: Request, _res: Response, next: NextFunction): void {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new ValidationError('Validation failed', errors.array())
    );
  }
  next();
}
