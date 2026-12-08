import { Router } from 'express';
import { impoundController } from '../controllers/impoundController.js';
import { authenticate } from '../middleware/auth.js';
import { authorize } from '../middleware/rbac.js';
import { ROLES } from '../constants/roles.js';

const router = Router();
const ALLOWED_ROLES = [ROLES.FIELD_AGENT, ROLES.SUPERVISOR, ROLES.ADMIN];

router.get('/lookup', authenticate, authorize(ALLOWED_ROLES), impoundController.lookupVehicle);
router.get('/seizures', authenticate, authorize(ALLOWED_ROLES), impoundController.listSeizures);
router.post('/seizures', authenticate, authorize(ALLOWED_ROLES), impoundController.createSeizure);
router.get('/releases', authenticate, authorize(ALLOWED_ROLES), impoundController.listReleases);
router.post('/releases', authenticate, authorize(ALLOWED_ROLES), impoundController.createRelease);

export default router;
