import { loadDeps } from '../lib/deps';
import { setCalendarAccess } from '../lib/handlers/members';
import { createHandler } from '../lib/http';

export const handler = createHandler(['POST'], (event) => setCalendarAccess(event, loadDeps()));
