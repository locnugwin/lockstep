import { DEMO_USER_ID } from '../../../coach/store';

type Context = { agent?: { resourceId?: string; threadId?: string } } | undefined;

export const userOf = (context: unknown) => (context as Context)?.agent?.resourceId ?? DEMO_USER_ID;

export const sessionOf = (context: unknown) => {
  const id = (context as Context)?.agent?.threadId;
  if (!id) throw new Error('No session: call the coach with a memory thread id (the live session id).');
  return id;
};
