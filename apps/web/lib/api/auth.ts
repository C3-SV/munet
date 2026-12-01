import {
    AuthUser,
    LoginPayload,
    LoginResponse,
    MembershipSummary,
} from "../../types/auth";
import { API_URL, buildApiUrl } from "./base-url";

// Error de auth con el estado HTTP, para que la UI oriente el siguiente paso.
export class AuthRequestError extends Error {
    status: number;

    constructor(message: string, status: number) {
        super(message);
        this.name = "AuthRequestError";
        this.status = status;
    }
}

async function authFetch(url: string, options: RequestInit): Promise<Response> {
    try {
        return await fetch(url, options);
    } catch {
        throw new AuthRequestError("No hay conexión con el servicio de acceso. Intenta de nuevo en breve.", 503);
    }
}

async function readAuthResponse<T>(res: Response, fallback: string): Promise<T> {
    if (!res.ok) {
        const payload = await res.json().catch(() => null);
        const message = typeof payload?.error === "string" ? payload.error : null;
        const statusMessage = res.status === 429
            ? "Demasiadas solicitudes de acceso. Espera un momento e intenta de nuevo."
            : res.status >= 500
                ? "El servicio de acceso no está disponible por el momento. Intenta de nuevo en breve."
                : fallback;
        throw new AuthRequestError(message || statusMessage, res.status);
    }

    return res.json().catch(() => {
        throw new AuthRequestError("El servicio de acceso no respondió correctamente. Intenta de nuevo en breve.", 503);
    }) as Promise<T>;
}

export interface ActivateAccountPayload {
    participant_code: string;
    event_id: string;
    initial_password: string;
    new_password: string;
}

// Hace login con `participant_code + password` y devuelve contexto inicial.
export async function loginRequest(
    payload: LoginPayload,
): Promise<LoginResponse> {
    const res = await authFetch(buildApiUrl(API_URL, "/auth/login"), {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
    });

    return readAuthResponse(res, "Error al iniciar sesión");
}

// Obtiene contexto auth actualizado (usuario + memberships activas).
export async function authContextRequest(token: string): Promise<{
    user: AuthUser;
    memberships: MembershipSummary[];
}> {
    const res = await authFetch(buildApiUrl(API_URL, "/auth/context"), {
        method: "GET",
        headers: {
            Authorization: `Bearer ${token}`,
        },
        cache: "no-store",
    });

    return readAuthResponse(res, "No se pudo refrescar el contexto de sesión");
}

export type ActivationEvent = {
    event_id: string;
    event_name: string;
};

type ActivationEventResponse = {
    event?: { id: string; name: string } | null;
    account_status: string;
};

// Valida cuentas pendientes de activacion por codigo de participante.
export async function validateActivationRequest(
    participant_code: string,
): Promise<{ success: boolean; events: ActivationEvent[] }> {
    const res = await authFetch(buildApiUrl(API_URL, `/auth/events-by-code/${encodeURIComponent(participant_code)}`), {
        method: "GET",
        headers: {
            "Content-Type": "application/json",
        },
        cache: "no-store",
    });

    const data = await readAuthResponse<{ events?: ActivationEventResponse[] }>(res, "Error al validar la cuenta");

    const formattedEvents = (data.events ?? []).flatMap((item) => {
        if (item.account_status !== "PENDING_ACTIVATION" || !item.event) {
            return [];
        }

        return [
            {
                event_id: item.event.id,
                event_name: item.event.name,
            },
        ];
    });

    return {
        success: true,
        events: formattedEvents,
    };
}

// Completa activacion inicial de cuenta en un evento puntual.
export async function activateAccountRequest(
    payload: ActivateAccountPayload,
): Promise<{ success: boolean }> {
    const res = await authFetch(buildApiUrl(API_URL, "/auth/activate"), {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        cache: "no-store",
        body: JSON.stringify(payload),
    });

    return readAuthResponse(res, "Error al activar la cuenta");
}
