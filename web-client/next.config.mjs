export default {
  devIndicators: false,
  typescript: {
    ignoreBuildErrors: process.env.CI === 'true' && process.env.TERM2_WEB_SKIP_TYPECHECK === '1',
  },
};
