-- Remove inherited PUBLIC execution from an admin-only RPC.
-- Keep the explicit grants for authenticated admins and service_role.
REVOKE EXECUTE ON FUNCTION public.admin_ai_consumption(integer) FROM PUBLIC;
