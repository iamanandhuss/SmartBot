import { Router, Request, Response, NextFunction } from 'express';
import { body, query, param } from 'express-validator';
import { EmployeeService } from './employee.service';
import { authenticate, requireManager } from '../../middleware/auth.middleware';
import { ForbiddenError } from '../../middleware/error.middleware';
import { validate } from '../../middleware/validate.middleware';
import { sendSuccess, sendCreated, sendNoContent, sendPaginated } from '../../utils/response.utils';

const router = Router();
const employeeService = new EmployeeService();

const scheduleBodyValidation = body('schedule')
  .optional()
  .isArray()
  .withMessage('Schedule must be an array');

// GET /employees (Admin/Manager view of all classified employees)
router.get(
  '/',
  authenticate,
  requireManager,
  [
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
    query('search').optional().isString().trim(),
    query('isActive').optional().isBoolean(),
    query('department').optional().isString().trim(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const opts = {
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 20,
        search: req.query.search as string | undefined,
        isActive: req.query.isActive !== undefined ? req.query.isActive === 'true' : undefined,
        department: req.query.department as string | undefined,
      };
      const { employees, total, page, limit } = await employeeService.findAll(opts);
      sendPaginated(res, employees, total, page, limit);
    } catch (err) {
      next(err);
    }
  }
);

// GET /employees/:id
router.get(
  '/:id',
  authenticate,
  [param('id').notEmpty()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (req.user?.role === 'VIEWER' && req.user.employeeId !== id) {
        throw new ForbiddenError('You can only view your own profile');
      }
      const employee = await employeeService.findById(id);
      sendSuccess(res, employee);
    } catch (err) {
      next(err);
    }
  }
);

// POST /employees
router.post(
  '/',
  authenticate,
  requireManager,
  [
    body('name').trim().notEmpty(),
    body('employeeCode').trim().notEmpty(),
    body('passkey')
      .optional({ values: 'falsy' })
      .isString()
      .trim()
      .isLength({ min: 4, max: 32 })
      .withMessage('Passkey must be 4-32 characters'),
    body('telegramId').optional({ values: 'falsy' }).isString(),
    body('email').optional({ values: 'falsy' }).isEmail().normalizeEmail(),
    body('annualLeaveQuota')
      .optional({ values: 'null' })
      .isInt({ min: 0, max: 365 })
      .withMessage('annualLeaveQuota must be between 0 and 365'),
    scheduleBodyValidation,
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employee = await employeeService.create(req.body);
      sendCreated(res, employee);
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /employees/:id
router.patch(
  '/:id',
  authenticate,
  requireManager,
  [
    param('id').notEmpty(),
    body('passkey')
      .optional({ values: 'falsy' })
      .isString()
      .trim()
      .isLength({ min: 4, max: 32 })
      .withMessage('Passkey must be 4-32 characters'),
    body('email').optional({ values: 'falsy' }).isEmail().normalizeEmail(),
    body('annualLeaveQuota')
      .optional({ values: 'null' })
      .isInt({ min: 0, max: 365 })
      .withMessage('annualLeaveQuota must be between 0 and 365'),
    scheduleBodyValidation,
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employee = await employeeService.update(String(req.params.id), req.body);
      sendSuccess(res, employee);
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /employees/:id/passkey - Admin resets/assigns an employee's short passkey
router.patch(
  '/:id/passkey',
  authenticate,
  requireManager,
  [
    param('id').notEmpty(),
    body('passkey')
      .trim()
      .isLength({ min: 4, max: 32 })
      .withMessage('Passkey must be between 4 and 32 characters'),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await employeeService.setPasskey(String(req.params.id), req.body.passkey);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /employees/:id/deactivate
router.patch(
  '/:id/deactivate',
  authenticate,
  requireManager,
  [param('id').notEmpty()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await employeeService.deactivate(String(req.params.id));
      sendNoContent(res);
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /employees/:id/activate
router.patch(
  '/:id/activate',
  authenticate,
  requireManager,
  [param('id').notEmpty()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await employeeService.activate(String(req.params.id));
      sendNoContent(res);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
