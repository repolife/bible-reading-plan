import { loadDeps } from '../lib/deps';
import { setMemberStatus } from '../lib/handlers/members';
import { createHandler } from '../lib/http';

export const handler = createHandler(['POST'], (event) => setMemberStatus(event, loadDeps()));
