// alyx-web-client：宿主半侧仅作为 Loader 行的占位入口。
// 浏览器半侧由 package.json 的 dsh.client 与 exports["./client"] 加载（src/client.js）。
export const name = "alyx-web-client";
export const inject: string[] = [];

export function apply(): void {
  // 无宿主侧逻辑；唯一会话守卫、心跳、未读均在 alyx-core-dsh/alyx-host。
}