import type { Response } from 'express';

type AuthFailure = { status?: number; code?: string; name?: string };

export const authAvailabilityStatus = (error?: AuthFailure | null) => {
  if (error?.status === 429 || error?.code === 'over_request_rate_limit') return 429;
  if (
    error?.status === 0 ||
    error?.status === 408 ||
    (error?.status ?? 0) >= 500 ||
    error?.name === 'AuthRetryableFetchError' ||
    error?.name === 'AuthUnknownError' ||
    error?.code === 'request_timeout' ||
    error?.code === 'unexpected_failure'
  ) return 503;
};

export const sendAuthUnavailable = (res: Response, status: 429 | 503 = 503) =>
  res.status(status).json({
    error: status === 429
      ? 'Demasiadas solicitudes de acceso. Espera un momento e intenta de nuevo.'
      : 'El servicio de acceso no está disponible por el momento. Intenta de nuevo en breve.',
  });

const INVALID_SESSION_CODES = new Set([
  'bad_jwt', 'no_authorization', 'session_expired', 'session_not_found', 'user_banned', 'user_not_found',
]);

export const sendAuthUserFailure = (res: Response, error: AuthFailure | null, invalidMessage: string) => {
  const status = authAvailabilityStatus(error);
  if (status) return sendAuthUnavailable(res, status);
  if (INVALID_SESSION_CODES.has(error?.code ?? '') || error?.name === 'AuthSessionMissingError') {
    return res.status(401).json({ error: invalidMessage });
  }
  return sendAuthUnavailable(res);
};
