import { Router, Request, Response, NextFunction } from 'express';
import { body, query, param } from 'express-validator';
import { EmployeeService } from './employee.service';
import { authenticate, requireManager } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { sendSuccess, sendCreated, sendNoContent, sendPaginated } from '../../utils/response.utils';

const router = Router();
const employeeService = new EmployeeService();

const scheduleBodyValidation = body('schedule')
  .optional()
  .isArray()
  .withMessage('Schedule must be an array');

// GET /employees
router.get(
  '/',
  authenticate,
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
      const employee = await employeeService.findById(String(req.params.id));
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
    body('telegramId').optional().isString(),
    body('email').optional().isEmail().normalizeEmail(),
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
  [param('id').notEmpty(), scheduleBodyValidation],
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
