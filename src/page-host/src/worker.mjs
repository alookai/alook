import { handleStaticPageHostRequest } from "./static-host.mjs";

export default {
  fetch(request, env, ctx) {
    return handleStaticPageHostRequest(request, env, ctx);
  },
};
