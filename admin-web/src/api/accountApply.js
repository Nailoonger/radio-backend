import http from '@/utils/http';

/**
 * 账号申请（2026-12-14）
 *
 * ⚠️ 与招新一样走云通道：申请期配置、申请单都存在云数据库里，Express 侧没有对应接口。
 *    `requestMode` 不是 cloud 时这些调用会直接失败 —— 界面上会以错误 toast 呈现，
 *    不做静默降级（静默降级会让人以为「存上了」，其实什么都没发生）。
 */

const base = '/admin/account-apply';

export const getConfig = () => http.get(`${base}/config`);
export const saveConfig = (body) => http.put(`${base}/config`, body);
export const listApplications = (params) => http.get(`${base}/applications`, { params });
export const reviewApplications = (body) => http.put(`${base}/applications/review`, body);
