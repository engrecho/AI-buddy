import { createContext, useContext, useState, useEffect, useCallback } from 'react';

const AuthContext = createContext(null);

// 统一登录入口：auth.bajiaolu.cn 负责验证，本站只消费会话
const SSO_BASE = 'https://auth.bajiaolu.cn';

function ssoLoginUrl() {
  return SSO_BASE + '/login?redirect=' + encodeURIComponent(window.location.href);
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(null);
  const [loading, setLoading] = useState(true);

  // 进入页面就问一次"我是谁"，身份来自统一登录的 Cookie
  useEffect(() => {
    let alive = true;
    fetch('/api/auth/me', { credentials: 'include', cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (alive && d && d.data) setUser(d.data);
      })
      .catch(() => {})
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  // 保留 login(token, user) 供旧的资料弹窗兼容使用
  const login = useCallback((newToken, newUser) => {
    if (newToken) setToken(newToken);
    if (newUser) setUser(newUser);
  }, []);

  const logout = useCallback(() => {
    setUser(null);
    setToken(null);
    fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
    // 退出统一登录，连带所有接入站点一起退出
    window.location.href = SSO_BASE + '/api/auth/logout';
  }, []);

  return (
    <AuthContext.Provider value={{ user, token, loading, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

export function getStoredToken() {
  return null;
}

export { ssoLoginUrl };
