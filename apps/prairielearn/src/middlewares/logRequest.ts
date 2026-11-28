import { type NextFunction, type Request, type Response } from 'express';

import { logger } from '@prairielearn/logger';

export default function (req: Request, res: Response, next: NextFunction) {
  if (req.method !== 'OPTIONS') {
    const isAnonymousRequest =
      req.path.startsWith('/pl/a/') ||
      Boolean(res.locals.is_anonymous_assessment) ||
      Boolean(res.locals.authn_user?.is_anonymous);
    logger.verbose('request', {
      timestamp: new Date().toISOString(),
      ip: isAnonymousRequest ? null : req.ip,
      forwardedIP: isAnonymousRequest ? null : req.headers['x-forwarded-for'],
      authn_user_id: res.locals.authn_user ? res.locals.authn_user.id : null,
      authn_user_uid: res.locals.authn_user ? res.locals.authn_user.uid : null,
      method: req.method,
      path: req.path,
      params: req.params,
      body: req.body,
      response_id: res.locals.response_id,
    });
  }
  next();
}
