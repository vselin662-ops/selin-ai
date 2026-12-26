let pendingLogin: Promise<string | null> | null = null;

export function requestAdminToken(): Promise<string | null> {
  pendingLogin ??= (async () => {
    try {
      const password = window.prompt('Пароль администратора');
      if (!password) return null;
      const response = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = await response.json();
      if (!data.token) return null;
      localStorage.setItem('selin_admin_token', data.token);
      return data.token as string;
    } catch (error) {
      console.warn('Admin login failed', error);
      return null;
    } finally {
      pendingLogin = null;
    }
  })();
  return pendingLogin;
}

export async function adminApi(url: string, options: RequestInit = {}): Promise<any> {
  let token = localStorage.getItem('selin_admin_token');
  
  const performLogin = requestAdminToken;

  if (!token) {
    token = await performLogin();
  }

  const sendRequest = async (currentStrToken: string | null) => {
    const headers = {
      ...options.headers,
      'Authorization': `Bearer ${currentStrToken || 'no-token'}`,
    } as Record<string, string>;
    return fetch(url, { ...options, headers });
  };

  try {
    let response = await sendRequest(token);
    if (token && (response.status === 401 || response.status === 403)) {
      console.log('🔄 Token expired, retrying login...');
      token = await performLogin();
      response = await sendRequest(token);
    }
    
    return response;
  } catch (err) {
    throw err;
  }
}
