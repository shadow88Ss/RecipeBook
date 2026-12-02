// Privacy layer routes, mounted at /v1/account:
//
//   GET    /consents   required document versions, what this account accepted, what is missing
//   POST   /consents   accept one document version { document, version }
//   GET    /export     the account's data as one JSON download (recent sign-in required)
//   DELETE /           hard-delete the account and all its data { confirm: "DELETE" }
//                      (recent sign-in required); 204
import { Router, type Request, type RequestHandler } from 'express';
import { AppError } from '../../lib/errors';
import { validate } from '../../middleware/validate';
import type { AuthContext } from '../../types/express';
import { accountDeleteSchema, consentCreateSchema, type ConsentCreateInput } from './account.schemas';
import type { AccountService } from './account.service';

function handle(fn: (auth: AuthContext, req: Request, res: Parameters<RequestHandler>[1]) => Promise<void>): RequestHandler {
  return async (req, res, next) => {
    if (!req.auth) return next(AppError.unauthenticated());
    try {
      await fn(req.auth, req, res);
    } catch (err) {
      next(err);
    }
  };
}

export function createAccountRouter(service: AccountService): Router {
  const router = Router();

  router.get('/consents', handle(async (auth, _req, res) => {
    res.status(200).json(await service.consents(auth));
  }));

  router.post('/consents', validate({ body: consentCreateSchema }), handle(async (auth, req, res) => {
    res.status(201).json(await service.accept(auth, req.body as ConsentCreateInput));
  }));

  router.get('/export', handle(async (auth, _req, res) => {
    const data = await service.exportData(auth);
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="myrecipebook-export-${date}.json"`);
    res.status(200).json(data);
  }));

  router.delete('/', validate({ body: accountDeleteSchema }), handle(async (auth, _req, res) => {
    await service.deleteAccount(auth);
    res.status(204).end();
  }));

  return router;
}
