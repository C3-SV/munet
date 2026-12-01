import { Request, Response } from "express";
import bcrypt from "bcrypt";
import { supabaseAdmin, createAuthClient } from "../lib/supabase";
import { logAuthAttempt } from "../utils/auth.logger";
import { authAvailabilityStatus, sendAuthUnavailable, sendAuthUserFailure } from "../utils/auth-errors";
import { getMembershipsByUserId } from "../services/auth-context.service";

type ActivateAccountBody = {
    participant_code: string;
    event_id: string;
    initial_password: string;
    new_password: string;
};

const ACTIVATION_FAILED = "No se pudo completar la activacion. Intenta de nuevo; tu contraseña inicial sigue vigente.";

// Deshace lo creado por una activacion que fallo a medias: borra el usuario de Auth creado en
// ESTA ejecucion (nunca uno previo) y revierte el vinculo en users, para que la cuenta siga
// pendiente y se pueda reintentar con la misma contraseña inicial. Cada paso es de mejor
// esfuerzo y solo registra su error: el cliente ya recibe un 500.
const compensateActivation = async (params: {
    authUserId: string;
    userId: string;
    previousEmail: string | null;
    usersUpdated: boolean;
}) => {
    if (params.usersUpdated) {
        const { error } = await supabaseAdmin
            .from("users")
            .update({
                supabase_auth_user_id: null,
                email: params.previousEmail,
                updated_at: new Date().toISOString(),
            })
            .eq("id", params.userId);

        if (error) {
            console.error("Compensacion: no se pudo revertir users", params.userId, error.message);
        }
    }

    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(params.authUserId);

    if (deleteError) {
        console.error("Compensacion: no se pudo borrar el usuario de Auth", params.authUserId, deleteError.message);
    }
};

// Flujo de activación:
// 1) valida membership pendiente por código + evento
// 2) verifica contraseña inicial de un solo uso
// 3) crea usuario en Supabase Auth
// 4) marca membership como ACTIVE
export const activateAccount = async (
    req: Request<{}, {}, ActivateAccountBody>,
    res: Response,
) => {
    try {
        const { participant_code, event_id, initial_password, new_password } =
            req.body;

        if (
            !participant_code ||
            !event_id ||
            !initial_password ||
            !new_password
        ) {
            // Evita llamadas incompletas que pueden crear estados parciales.
            return res.status(400).json({
                error: "participant_code, event_id, initial_password y new_password son requeridos",
            });
        }

        // 1. buscar membership
        const { data: membership, error: findError, status: findStatus } = await supabaseAdmin
            .from("event_memberships")
            .select("*")
            .eq("participant_code", participant_code)
            .eq("event_id", event_id)
            .is("deleted_at", null)
            .maybeSingle();
        // maybeSingle evita excepcion y nos deja diferenciar "no existe" vs error real.

        if (findError) {
            console.error(findError);
            return sendAuthUnavailable(res, authAvailabilityStatus({ status: findStatus }));
        }

        if (!membership) {
            // Registramos intento fallido para trazabilidad de soporte/auditoria.
            await logAuthAttempt({
                event_id,
                participant_code,
                attempt_type: "ACTIVATION",
                result: "FAILURE",
                failure_reason: "MEMBERSHIP_NOT_FOUND",
            });

            return res.status(404).json({ error: "Membership no encontrado" });
        }

        // 2. validar estado
        if (membership.account_status !== "PENDING_ACTIVATION") {
            // Solo cuentas pendientes pueden consumir password inicial de un solo uso.
            await logAuthAttempt({
                event_id,
                participant_code,
                event_membership_id: membership.id,
                attempt_type: "ACTIVATION",
                result: "FAILURE",
                failure_reason: "ALREADY_ACTIVATED",
            });

            return res
                .status(400)
                .json({ error: "Cuenta ya activada o invalida" });
        }

        // 3. validar contraseña inicial
        if (!membership.initial_password_hash) {
            // Protege contra cuentas mal provisionadas sin credencial temporal.
            await logAuthAttempt({
                event_id,
                participant_code,
                event_membership_id: membership.id,
                attempt_type: "ACTIVATION",
                result: "FAILURE",
                failure_reason: "INITIAL_PASSWORD_NOT_CONFIGURED",
            });

            return res.status(400).json({
                error: "La cuenta no tiene contraseña inicial configurada",
            });
        }

        const isInitialPasswordValid = await bcrypt.compare(
            initial_password,
            membership.initial_password_hash,
        );

        if (!isInitialPasswordValid) {
            // No revelamos detalle sensible; respondemos credenciales invalidas.
            await logAuthAttempt({
                event_id,
                participant_code,
                event_membership_id: membership.id,
                attempt_type: "ACTIVATION",
                result: "FAILURE",
                failure_reason: "INVALID_INITIAL_PASSWORD",
            });

            return res.status(401).json({ error: "Credenciales invalidas" });
        }

        const { data: userRecord, error: userFindError, status: userFindStatus } = await supabaseAdmin
            .from("users")
            .select("email")
            .eq("id", membership.user_id)
            .single();

        if (userFindError || !userRecord) {
            return sendAuthUnavailable(res, authAvailabilityStatus({ status: userFindStatus }));
        }

        // Usamos su correo real si existe, si no, usamos el fallback
        const resolvedEmail =
            userRecord.email || `${participant_code}@munet.local`;
        // Fallback de email mantiene flujo de activacion aun sin correo real cargado.

        // 4. crear usuario en Supabase Auth
        const { data: authData, error: authError } =
            await supabaseAdmin.auth.admin.createUser({
                email: resolvedEmail,
                password: new_password,
                email_confirm: true,
            });
        // email_confirm true evita dependencia de flujo de verificacion por correo en onboarding.

        const unavailableStatus = authAvailabilityStatus(authError);
        if (unavailableStatus) {
            console.error("Auth no disponible al activar", authError?.code, authError?.status);
            return sendAuthUnavailable(res, unavailableStatus);
        }

        if (authError) {
            // Si falla Auth, no avanzamos updates locales para evitar inconsistencias.
            await logAuthAttempt({
                event_id,
                participant_code,
                event_membership_id: membership.id,
                attempt_type: "ACTIVATION",
                result: "FAILURE",
                failure_reason: authError.message,
            });

            return res.status(400).json({ error: authError.message });
        }

        const authUserId = authData.user?.id;
        if (!authUserId) return sendAuthUnavailable(res);

        // 5. actualizar users 
        const { error: userError } = await supabaseAdmin
            .from("users")
            .update({
                supabase_auth_user_id: authUserId,
                email: resolvedEmail,
                updated_at: new Date().toISOString(),
            })
            .eq("id", membership.user_id);

        if (userError) {
            console.error("Activacion: no se pudo vincular el usuario de Auth", userError.message);
            await compensateActivation({
                authUserId,
                userId: membership.user_id,
                previousEmail: userRecord.email ?? null,
                usersUpdated: false,
            });
            return res.status(500).json({ error: ACTIVATION_FAILED });
        }

        // 6. actualizar membership
        const { error: membershipUpdateError } = await supabaseAdmin
            .from("event_memberships")
            .update({
                account_status: "ACTIVE",
                activated_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                initial_password_hash: null,
            })
            .eq("id", membership.id);

        if (membershipUpdateError) {
            console.error("Activacion: no se pudo activar la membresia", membershipUpdateError.message);
            await compensateActivation({
                authUserId,
                userId: membership.user_id,
                previousEmail: userRecord.email ?? null,
                usersUpdated: true,
            });
            await logAuthAttempt({
                event_id,
                participant_code,
                event_membership_id: membership.id,
                attempt_type: "ACTIVATION",
                result: "FAILURE",
                failure_reason: "ACTIVATION_ROLLED_BACK",
            });
            return res.status(500).json({ error: ACTIVATION_FAILED });
        }

        // 7. log intento
        await logAuthAttempt({
            event_id,
            participant_code,
            event_membership_id: membership.id,
            attempt_type: "ACTIVATION",
            result: "SUCCESS",
        });

        return res.json({ success: true });
    } catch (error) {
        console.error(error);
        return sendAuthUnavailable(res);
    }
};

// Bloqueo persistente de login (Q02-1). El limitador en memoria cuenta por instancia en Vercel;
// este limite sale de auth_attempts, compartida por todas las instancias.
// Con LOGIN_LOCK_MAX_FAILURES fallos LOGIN en los ultimos LOGIN_LOCK_WINDOW_MS se rechaza el intento.
export const LOGIN_LOCK_MAX_FAILURES = 5;
export const LOGIN_LOCK_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCKED_MESSAGE = "Demasiados intentos. Espera unos minutos e intenta de nuevo.";

// Cuenta fallos recientes con el mismo participant_code que se guarda en el log.
// Si la consulta falla no bloquea: el conteo es telemetria y no debe cerrar el acceso.
const isLoginLocked = async (participantCode: string) => {
    try {
        const since = new Date(Date.now() - LOGIN_LOCK_WINDOW_MS).toISOString();
        const { count, error } = await supabaseAdmin
            .from("auth_attempts")
            .select("id", { count: "exact", head: true })
            .eq("participant_code", participantCode)
            .eq("attempt_type", "LOGIN")
            .eq("result", "FAILURE")
            .in("failure_reason", ["MEMBERSHIP_NOT_FOUND", "INVALID_CREDENTIALS"])
            .gte("created_at", since);

        if (error) {
            console.error("Bloqueo de login: no se pudo contar los intentos fallidos", error.message);
            return false;
        }

        return (count ?? 0) >= LOGIN_LOCK_MAX_FAILURES;
    } catch (error) {
        console.error("Bloqueo de login: no se pudo contar los intentos fallidos", error);
        return false;
    }
};

type LoginBody = {
    participant_code: string;
    password: string;
};

// Login por participant_code:
// - localiza membership ACTIVE
// - resuelve usuario base y su email
// - autentica con Supabase Auth
// - devuelve sesión + memberships para contexto frontend
export const login = async (req: Request<{}, {}, LoginBody>, res: Response) => {
    try {
        const { participant_code: rawCode, password } = req.body ?? {};
        const participant_code = typeof rawCode === "string" ? rawCode.trim() : "";

        if (!participant_code || typeof password !== "string" || !password.trim()) {
            // Validacion temprana evita consultas innecesarias a DB/Auth.
            return res
                .status(400)
                .json({ error: "participant_code y password son requeridos" });
        }

        // 0. bloqueo persistente: antes de consultar membresias o Auth. Aplica igual exista o no
        // el codigo, para no revelar cual existe.
        if (await isLoginLocked(participant_code)) {
            await logAuthAttempt({
                participant_code,
                attempt_type: "LOGIN",
                result: "FAILURE",
                failure_reason: "LOCKED",
            });

            return res.status(429).json({ error: LOGIN_LOCKED_MESSAGE });
        }

        // 1. buscar memberships activas por codigo participante
        const { data: memberships, error: membershipsError, status: membershipsStatus } =
            await supabaseAdmin
                .from("event_memberships")
                .select("id, event_id, user_id, account_status")
                .eq("participant_code", participant_code)
                .eq("account_status", "ACTIVE")
                .is("deleted_at", null);
        // Login ignora memberships borradas/logicamente desactivadas.

        if (membershipsError) {
            console.error("No se pudieron consultar las membresías de login", membershipsError.message);
            return sendAuthUnavailable(res, authAvailabilityStatus({ status: membershipsStatus }));
        }

        if (!memberships?.length) {
            // participant_code inexistente o no activo: mismo 401 que una contraseña incorrecta,
            // para no revelar qué códigos existen (Q02-2). El motivo real queda solo en el log.
            await logAuthAttempt({
                participant_code,
                attempt_type: "LOGIN",
                result: "FAILURE",
                failure_reason: "MEMBERSHIP_NOT_FOUND",
            });
            return res.status(401).json({ error: "Credenciales invalidas" });
        }

        const uniqueUserIds = [
            ...new Set(memberships.map((membership) => membership.user_id)),
        ];

        if (uniqueUserIds.length > 1) {
            // Regla de integridad: un codigo debe mapear a un solo usuario base.
            return res.status(409).json({
                error: "El participant_code esta asociado a multiples usuarios. Contacta a soporte para corregirlo.",
            });
        }

        // 2. obtener usuario
        const { data: user, error: userError, status: userStatus } = await supabaseAdmin
            .from("users")
            .select("*")
            .eq("id", uniqueUserIds[0])
            .maybeSingle();

        if (userError) {
            console.error("No se pudo consultar el usuario de login", userError.message);
            return sendAuthUnavailable(res, authAvailabilityStatus({ status: userStatus }));
        }

        if (!user) {
            return res.status(404).json({ error: "Usuario no encontrado" });
        }

        if (!user.email) {
            return res.status(400).json({ error: "Usuario sin email" });
        }

        // 3. login con Supabase Auth
        const authClient = createAuthClient();

        const { data: authData, error: authError } =
            await authClient.auth.signInWithPassword({
                email: user.email,
                password,
            });
        // La autenticacion final vive en Supabase Auth, no en hash local por membership.

        const unavailableStatus = authAvailabilityStatus(authError);
        if (authError?.code === "invalid_credentials" && !unavailableStatus) {
            await logAuthAttempt({
                event_id: memberships[0]?.event_id,
                participant_code,
                event_membership_id: memberships[0]?.id,
                attempt_type: "LOGIN",
                result: "FAILURE",
                failure_reason: "INVALID_CREDENTIALS",
            });
            return res.status(401).json({ error: "Credenciales invalidas" });
        }

        if (authError?.code === "user_banned" || authError?.code === "email_not_confirmed") {
            if (!unavailableStatus) return res.status(401).json({ error: "Credenciales invalidas" });
        }

        if (authError || !authData.session || !authData.user) {
            console.error("Auth no disponible al ingresar", authError?.code, authError?.status);
            return sendAuthUnavailable(res, unavailableStatus);
        }

        // 4. actualizar ultimo login
        const { error: lastLoginError } = await supabaseAdmin
            .from("event_memberships")
            .update({
                last_login_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                updated_by_user_id: user.id,
            })
            .eq("user_id", user.id)
            .eq("account_status", "ACTIVE")
            .is("deleted_at", null);

        if (lastLoginError) {
            // Es telemetria: un fallo no debe impedir el login, pero no puede pasar en silencio.
            console.error("No se pudo actualizar last_login_at", lastLoginError.message);
        }
        // Actualizamos todas las memberships activas del usuario para telemetria de acceso.

        // 5. obtener contexto de eventos
        const membershipContext = await getMembershipsByUserId(user.id);
        // memberships via service ya vienen filtradas y enriquecidas para selector de evento.

        // 6. log intento
        await logAuthAttempt({
            event_id: memberships[0]?.event_id,
            participant_code,
            event_membership_id: memberships[0]?.id,
            attempt_type: "LOGIN",
            result: "SUCCESS",
        });

        return res.json({
            session: authData.session,
            user: authData.user,
            memberships: membershipContext,
        });
    } catch (error) {
        console.error(error);
        return sendAuthUnavailable(res);
    }
};

// Refresca contexto de sesión usando token bearer actual.
export const getAuthContext = async (req: Request, res: Response) => {
    try {
        if (!req.auth) {
            // Requiere middleware auth previo para inyectar token+memberships en req.
            return res.status(401).json({ error: "No autorizado" });
        }

        const { data, error } = await supabaseAdmin.auth.getUser(
            req.auth.token,
        );

        if (error || !data.user) {
            return sendAuthUserFailure(res, error, "Sesion invalida");
        }

        return res.json({
            user: data.user,
            memberships: req.auth.memberships,
        });
    } catch (error) {
        console.error(error);
        return sendAuthUnavailable(res);
    }
};
