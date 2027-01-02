// Shared 503 guard — routers check catalog readiness the same way
// everywhere: sends the error and returns false when not configured.
export const catalogGuard = (ready, label = 'catalog') => (res) => {
  if (!ready()) {
    res.status(503).json({ error: `${label} not configured (SUPABASE_*)` });
    return false;
  }
  return true;
};
