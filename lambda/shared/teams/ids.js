// Entra ID identifies tenants, apps and users by GUIDs. The platform stores
// them in lower case, so input is lowered before this check. A tenant ID is
// part of the URL of every request to Microsoft, so nothing else may stand in
// its place. This module loads no dependency: the Lambdas that read settings
// do not all package jose, which ./client.js loads.
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
