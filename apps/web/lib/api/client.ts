import { useAuthStore } from "../../stores/auth.store";
import { runPracticeRequest } from "../practice/gateway";
import { isPracticeEvent } from "../practice/constants";
import { PRACTICE_UNAVAILABLE_MESSAGE, PracticeRequestError } from "../practice/router";
import { API_URL, buildApiUrl } from "./base-url";

export class ApiError extends Error {
    status: number;
    payload: unknown;

    constructor(message: string, status: number, payload: unknown) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.payload = payload;
    }
}

const REQUEST_TIMEOUT_MS = 30000;
const RETRYABLE_STATUSES = new Set([502, 503, 504, 520]);

type RequestOptions = {
    method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    token: string;
    eventId?: string | null;
    body?: unknown;
    cache?: RequestCache;
};

export const requestApi = async <T>(
    path: string,
    { method = "GET", token, eventId, body, cache = "no-store" }: RequestOptions,
): Promise<T> => {
    // Modo práctica: el evento local se atiende en el navegador, sin red y sin token.
    if (isPracticeEvent(eventId)) {
        // Sin usuario no hay base propia: se falla cerrado en vez de compartir una base anónima.
        const userId = useAuthStore.getState().user?.id;
        if (!userId) {
            throw new ApiError(PRACTICE_UNAVAILABLE_MESSAGE, 501, { error: PRACTICE_UNAVAILABLE_MESSAGE });
        }

        try {
            return (await runPracticeRequest({
                userId,
                method,
                path,
                body,
            })) as T;
        } catch (error) {
            if (error instanceof PracticeRequestError) {
                throw new ApiError(error.message, error.status, { error: error.message });
            }
            throw error;
        }
    }

    // Cliente base para requests autenticados; agrega token y evento activo.
    const send = () =>
        fetch(buildApiUrl(API_URL, path), {
            method,
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
                ...(eventId ? { "x-event-id": eventId } : {}),
            },
            cache,
            // Sin tope, una API o Supabase colgados dejan la pantalla cargando sin error.
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ...(body ? { body: JSON.stringify(body) } : {}),
        });

    let response: Response;
    try {
        response = await send();
        // Solo las lecturas se reintentan: repetir una escritura podría duplicarla.
        if (method === "GET" && RETRYABLE_STATUSES.has(response.status)) {
            await new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 1000));
            response = await send();
        }
    } catch (error) {
        if (method !== "GET") throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 1000));
        response = await send();
    }

    const payload = await response.json().catch(() => ({}));

    // Sesión inválida o expirada: limpia la sesión local y vuelve al login en lugar de dejar la pantalla pegada.
    if (response.status === 401 && typeof window !== "undefined") {
        useAuthStore.getState().logout();

        if (window.location.pathname !== "/login") {
            window.location.replace("/login");
        }
    }

    // Homologa errores backend para manejo centralizado en UI.
    if (!response.ok) {
        throw new ApiError(
            (payload as { error?: string })?.error ?? "Error en la solicitud",
            response.status,
            payload,
        );
    }

    return payload as T;
};
