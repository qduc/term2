export default {
  typescript: {
    ignoreBuildErrors: process.env.CI === 'true' && process.env.TERM2_WEB_SKIP_TYPECHECK === '1',
  },
};
