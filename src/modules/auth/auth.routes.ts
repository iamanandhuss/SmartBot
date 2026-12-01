import { Router, Request, Response, NextFunction } from 'express';
import { body } from 'express-validator';
import { AuthService } from './auth.service';
import { validate } from '../../middleware/validate.middleware';
import { authenticate } from '../../middleware/auth.middleware';
import { sendSuccess, sendCreated } from '../../utils/response.utils';

const router = Router();
const authService = new AuthService();

// GET /auth/setup-status - Check if initial administrator account exists
router.get('/setup-status', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const status = await authService.getSetupStatus();
    sendSuccess(res, status);
  } catch (err) {
    next(err);
  }
});

// POST /auth/register (bootstrap single admin only)
router.post(
  '/register',
  [
    body('email').isEmail().normalizeEmail(),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
    body('name').trim().notEmpty().withMessage('Name is required'),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Roles are assigned by the server: the first account is the bootstrap
      // administrator, and later public registrations are viewers.
      const result = await authService.register(req.body);
      sendCreated(res, result);
    } catch (err) {
      next(err);
    }
  }
);

// POST /auth/login
router.post(
  '/login',
  [
    body('email').isEmail().normalizeEmail(),
    body('password').notEmpty(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await authService.login(req.body);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }
);

// POST /auth/refresh
router.post(
  '/refresh',
  [body('refreshToken').notEmpty()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tokens = await authService.refreshToken(req.body.refreshToken);
      sendSuccess(res, tokens);
    } catch (err) {
      next(err);
    }
  }
);

// POST /auth/passkey-login - Staff sign-in using Employee Code and short Passkey
router.post(
  '/passkey-login',
  [
    body('employeeCode').trim().notEmpty().withMessage('Employee Code is required'),
    body('passkey').trim().notEmpty().withMessage('Passkey is required'),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await authService.loginWithPasskey({
        employeeCode: req.body.employeeCode,
        passkey: req.body.passkey,
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }
);

// GET /auth/me
router.get(
  '/me',
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = await authService.getMe(req.user!.userId);
      sendSuccess(res, user);
    } catch (err) {
      next(err);
    }
  }
);

// PUT /auth/my-schedule - Set user's own usual time in and time out (stored in User DB)
router.put(
  '/my-schedule',
  authenticate,
  [
    body('usualTimeIn')
      .matches(/^([01]\d|2[0-3]):([0-5]\d)$/)
      .withMessage('usualTimeIn must be in HH:MM 24h format (e.g. 09:00)'),
    body('usualTimeOut')
      .matches(/^([01]\d|2[0-3]):([0-5]\d)$/)
      .withMessage('usualTimeOut must be in HH:MM 24h format (e.g. 18:00)'),
    body('graceMinutes').optional().isInt({ min: 0, max: 60 }),
    body('workdays').optional().isArray(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = await authService.updateMySchedule(req.user!.userId, req.body);
      sendSuccess(res, user);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
