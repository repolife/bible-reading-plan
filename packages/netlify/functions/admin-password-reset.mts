import { loadDeps } from '../lib/deps';
import { resetMemberPassword } from '../lib/handlers/members';
import { createHandler } from '../lib/http';

export const handler = createHandler(['POST'], (event) => resetMemberPassword(event, loadDeps()));
