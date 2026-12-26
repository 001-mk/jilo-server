export const DASHBOARD_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <title>Mogo Admin</title>
    <link rel="stylesheet" href="dashboard/styles.css" />
  </head>
  <body>
    <main class="shell">
      <section id="login-view" class="auth-card" hidden>
        <div class="brand-mark">M</div>
        <p class="eyebrow">Mogo Marketplace</p>
        <h1>Admin sign in</h1>
        <p class="muted">Use your staff or super-admin account.</p>
        <form id="login-form">
          <label>Email<input id="email" type="email" autocomplete="username" required /></label>
          <label>Password<input id="password" type="password" autocomplete="current-password" required /></label>
          <button type="submit">Sign in</button>
          <p id="login-error" class="error" role="alert"></p>
        </form>
        <form id="mfa-form" hidden>
          <label>Authenticator code<input id="mfa-code" inputmode="numeric" autocomplete="one-time-code" required /></label>
          <button type="submit">Verify code</button>
          <button type="button" id="mfa-back" class="secondary">Back</button>
          <p id="mfa-error" class="error" role="alert"></p>
        </form>
      </section>

      <section id="dashboard-view" hidden>
        <header class="topbar">
          <div>
            <p class="eyebrow">Mogo Marketplace</p>
            <h1>Admin dashboard</h1>
            <p id="welcome" class="muted"></p>
          </div>
          <div class="actions">
            <label class="period">Period
              <select id="period">
                <option value="7">7 days</option>
                <option value="30" selected>30 days</option>
                <option value="90">90 days</option>
                <option value="365">1 year</option>
              </select>
            </label>
            <button id="refresh" class="secondary">Refresh</button>
            <button id="logout" class="secondary">Sign out</button>
          </div>
        </header>

        <nav class="admin-nav" aria-label="Admin sections">
          <button class="nav-item active" data-view="overview">Overview</button>
          <button class="nav-item" data-view="users">Users</button>
          <button class="nav-item" data-view="vendors">Vendors</button>
          <button class="nav-item" data-view="products">Products</button>
          <button class="nav-item" data-view="orders">Orders</button>
        </nav>

        <p id="dashboard-error" class="error panel-error" role="alert"></p>
        <div id="overview-panel">
          <section id="stats" class="stats" aria-label="Dashboard statistics"></section>

          <div class="grid">
            <section class="panel">
              <div class="panel-heading"><h2>Orders by status</h2><span id="period-label"></span></div>
              <div id="order-statuses" class="status-list"></div>
            </section>
            <section class="panel">
              <div class="panel-heading"><h2>Top vendors</h2><span>By sales</span></div>
              <div id="top-vendors" class="vendor-list"></div>
            </section>
          </div>

          <section class="panel orders-panel">
            <div class="panel-heading"><h2>Recent orders</h2><span>Latest five</span></div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Order</th><th>Status</th><th>Payment</th><th>Total</th><th>Created</th></tr></thead>
                <tbody id="recent-orders"></tbody>
              </table>
            </div>
          </section>
        </div>

        <section id="manage-panel" class="panel manage-panel" hidden>
          <div class="manage-heading">
            <div><p class="eyebrow">Management</p><h2 id="manage-title">Users</h2></div>
            <form id="manage-search" class="search-form">
              <input id="search-input" type="search" placeholder="Search" aria-label="Search records" />
              <button type="submit" class="secondary">Search</button>
            </form>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr id="manage-head"></tr></thead>
              <tbody id="manage-body"></tbody>
            </table>
          </div>
          <footer class="pagination">
            <span id="page-summary"></span>
            <div><button id="page-prev" class="secondary">Previous</button><button id="page-next" class="secondary">Next</button></div>
          </footer>
        </section>
      </section>
    </main>
    <script src="dashboard/app.js" defer></script>
  </body>
</html>`;

export const DASHBOARD_STYLES = `
:root { font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #17201c; background: #f3f6f4; font-synthesis: none; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; background: radial-gradient(circle at top left, #dff6e9 0, transparent 32rem), #f3f6f4; }
button, input, select { font: inherit; }
button { border: 0; border-radius: 10px; padding: .72rem 1rem; background: #176b46; color: white; cursor: pointer; font-weight: 700; }
button:hover { background: #105c3a; }
button:disabled { cursor: wait; opacity: .65; }
.secondary { background: white; color: #263c31; border: 1px solid #d2ddd7; }
.secondary:hover { background: #f7faf8; }
.shell { width: min(1180px, calc(100% - 2rem)); margin: 0 auto; padding: 2rem 0 4rem; }
.auth-card { width: min(420px, 100%); margin: 8vh auto 0; background: white; border: 1px solid #dce6e0; border-radius: 20px; padding: 2rem; box-shadow: 0 24px 70px rgba(26, 65, 45, .12); }
.brand-mark { display: grid; place-items: center; width: 46px; height: 46px; border-radius: 14px; background: #176b46; color: white; font-size: 1.4rem; font-weight: 900; }
.eyebrow { margin: 1rem 0 .3rem; color: #176b46; font-size: .75rem; font-weight: 800; letter-spacing: .12em; text-transform: uppercase; }
h1, h2, p { margin-top: 0; }
h1 { margin-bottom: .35rem; letter-spacing: -.035em; }
h2 { margin-bottom: 0; font-size: 1rem; }
.muted { color: #68766f; }
form { display: grid; gap: 1rem; margin-top: 1.5rem; }
label { display: grid; gap: .4rem; color: #3f4f47; font-size: .86rem; font-weight: 700; }
input, select { width: 100%; border: 1px solid #cbd8d1; border-radius: 10px; padding: .72rem .8rem; background: white; color: #17201c; outline: none; }
input:focus, select:focus { border-color: #268c61; box-shadow: 0 0 0 3px rgba(38, 140, 97, .13); }
.error { min-height: 1.2rem; margin: 0; color: #b42318; font-size: .86rem; }
.topbar { display: flex; align-items: flex-end; justify-content: space-between; gap: 1.5rem; margin-bottom: 1.5rem; }
.topbar .eyebrow { margin-top: 0; }
.actions { display: flex; align-items: flex-end; gap: .65rem; }
.period { min-width: 125px; }
.panel-error:empty { display: none; }
.panel-error { background: #fff1f0; border: 1px solid #ffd2cf; border-radius: 10px; padding: .8rem 1rem; margin-bottom: 1rem; }
.admin-nav { display: flex; gap: .35rem; overflow-x: auto; margin: 0 0 1rem; padding: .35rem; background: #e7ede9; border-radius: 12px; }
.nav-item { flex: 0 0 auto; padding: .62rem .9rem; background: transparent; color: #526159; }
.nav-item:hover { background: rgba(255, 255, 255, .65); }
.nav-item.active { background: white; color: #176b46; box-shadow: 0 2px 8px rgba(27, 61, 43, .08); }
.stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1rem; margin-bottom: 1rem; }
.stat, .panel { background: rgba(255, 255, 255, .94); border: 1px solid #dce6e0; border-radius: 16px; box-shadow: 0 10px 30px rgba(36, 68, 51, .05); }
.stat { padding: 1.25rem; }
.stat-label { color: #6b7871; font-size: .78rem; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; }
.stat-value { display: block; margin-top: .45rem; font-size: 1.75rem; font-weight: 800; letter-spacing: -.04em; }
.stat-note { display: block; margin-top: .3rem; color: #7a8780; font-size: .78rem; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin-bottom: 1rem; }
.panel { padding: 1.25rem; min-width: 0; }
.panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: 1rem; }
.panel-heading span { color: #7b8981; font-size: .78rem; }
.status-list, .vendor-list { display: grid; gap: .8rem; }
.status-row, .vendor-row { display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
.status-name { text-transform: capitalize; }
.pill { border-radius: 999px; padding: .25rem .55rem; background: #e8f5ee; color: #176b46; font-size: .76rem; font-weight: 800; }
.vendor-meta { color: #7b8981; font-size: .78rem; text-align: right; }
.empty { color: #7b8981; padding: 1rem 0; }
.manage-panel { min-height: 420px; }
.manage-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; margin-bottom: 1rem; }
.manage-heading .eyebrow { margin: 0 0 .25rem; }
.manage-heading h2 { font-size: 1.3rem; }
.search-form { display: flex; gap: .5rem; margin: 0; }
.search-form input { min-width: 240px; }
.record-primary { font-weight: 750; }
.record-secondary { display: block; margin-top: .18rem; color: #7a8780; font-size: .76rem; }
.table-action { padding: .42rem .7rem; font-size: .76rem; }
.pagination { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-top: 1rem; color: #718078; font-size: .82rem; }
.pagination div { display: flex; gap: .5rem; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: .88rem; }
th { color: #718078; font-size: .72rem; letter-spacing: .06em; text-align: left; text-transform: uppercase; }
th, td { padding: .85rem .7rem; border-bottom: 1px solid #e6ece8; white-space: nowrap; }
tbody tr:last-child td { border-bottom: 0; }
[hidden] { display: none !important; }
@media (max-width: 820px) { .stats { grid-template-columns: repeat(2, 1fr); } .grid { grid-template-columns: 1fr; } .topbar, .manage-heading { align-items: flex-start; flex-direction: column; } .actions { width: 100%; flex-wrap: wrap; } .search-form { width: 100%; } .search-form input { min-width: 0; } }
@media (max-width: 480px) { .shell { width: min(100% - 1rem, 1180px); padding-top: .5rem; } .auth-card { margin-top: 1rem; padding: 1.35rem; } .stats { grid-template-columns: 1fr; } .actions button { flex: 1; } }
`;

export const DASHBOARD_SCRIPT = `
(() => {
  const apiBase = window.location.pathname.replace(/\\/dashboard\\/?$/, '');
  const byId = (id) => document.getElementById(id);
  const loginView = byId('login-view');
  const dashboardView = byId('dashboard-view');
  let csrfToken = '';
  let mfaToken = '';
  let currentView = 'overview';
  let currentPage = 1;
  let totalPages = 1;

  const views = {
    users: {
      title: 'Users', path: '/admin/users', headings: ['User', 'Role', 'Status', 'Verified', 'Joined'],
      cells: (item) => [[item.firstName + ' ' + (item.lastName || ''), item.email], text(item.role), text(item.status), item.emailVerifiedAt ? 'Yes' : 'No', date(item.createdAt)],
    },
    vendors: {
      title: 'Vendors', path: '/admin/vendors', headings: ['Store', 'Status', 'Commission', 'Created', 'Action'],
      cells: (item) => [[item.storeName, item.contactEmail], text(item.status), item.commissionRate + '%', date(item.createdAt), item.status === 'pending' ? { label: 'Approve', action: 'approve-vendor', id: item.id } : '—'],
    },
    products: {
      title: 'Products', path: '/admin/products', headings: ['Product', 'Vendor', 'Status', 'Price', 'Action'],
      cells: (item) => [[item.name, item.category?.name || 'Uncategorised'], item.vendor?.storeName || '—', text(item.status), money(item.minPrice), item.status === 'pending_review' ? { label: 'Approve', action: 'approve-product', id: item.id } : '—'],
    },
    orders: {
      title: 'Orders', path: '/admin/orders', headings: ['Order', 'Customer', 'Status', 'Payment', 'Total', 'Created'],
      cells: (item) => [item.orderNumber, item.contactEmail, text(item.status), text(item.paymentStatus), money(item.grandTotal), date(item.createdAt)],
    },
  };

  const request = async (path, init = {}) => {
    const response = await fetch(apiBase + path, { credentials: 'same-origin', ...init });
    const body = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(new Error(body?.message || 'Request failed'), { status: response.status });
    return body;
  };

  const issueCsrf = async () => {
    const result = await request('/auth/csrf');
    csrfToken = result.csrfToken;
  };

  const showLogin = () => {
    dashboardView.hidden = true;
    loginView.hidden = false;
  };

  const showDashboard = (user) => {
    loginView.hidden = true;
    dashboardView.hidden = false;
    byId('welcome').textContent = user ? 'Signed in as ' + user.email : '';
  };

  const money = (value) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(value || 0) / 100);
  const text = (value) => String(value ?? '').replaceAll('_', ' ');
  const date = (value) => value ? new Date(value).toLocaleDateString() : '—';

  const stat = (label, value, note = '') => {
    const node = document.createElement('article');
    node.className = 'stat';
    const labelNode = document.createElement('span');
    labelNode.className = 'stat-label';
    labelNode.textContent = label;
    const valueNode = document.createElement('strong');
    valueNode.className = 'stat-value';
    valueNode.textContent = value;
    const noteNode = document.createElement('span');
    noteNode.className = 'stat-note';
    noteNode.textContent = note;
    node.append(labelNode, valueNode, noteNode);
    return node;
  };

  const render = (data) => {
    const stats = byId('stats');
    stats.replaceChildren(
      stat('Gross merchandise value', money(data.gmv), data.periodDays + '-day total'),
      stat('Orders', data.orders, data.periodDays + '-day sales'),
      stat('Customers', data.customers, data.newCustomers + ' new'),
      stat('Active vendors', data.vendors.active, data.vendors.pendingApproval + ' awaiting approval'),
      stat('Products to review', data.productsPendingReview, 'Pending moderation'),
    );

    byId('period-label').textContent = 'Last ' + data.periodDays + ' days';
    const statuses = byId('order-statuses');
    statuses.replaceChildren();
    const statusEntries = Object.entries(data.ordersByStatus);
    if (!statusEntries.length) statuses.append(Object.assign(document.createElement('p'), { className: 'empty', textContent: 'No orders in this period.' }));
    for (const [name, count] of statusEntries) {
      const row = document.createElement('div');
      row.className = 'status-row';
      const nameNode = document.createElement('span');
      nameNode.className = 'status-name';
      nameNode.textContent = text(name);
      const countNode = document.createElement('span');
      countNode.className = 'pill';
      countNode.textContent = count;
      row.append(nameNode, countNode);
      statuses.append(row);
    }

    const vendors = byId('top-vendors');
    vendors.replaceChildren();
    if (!data.topVendors.length) vendors.append(Object.assign(document.createElement('p'), { className: 'empty', textContent: 'No vendor sales yet.' }));
    for (const vendor of data.topVendors) {
      const row = document.createElement('div');
      row.className = 'vendor-row';
      const name = document.createElement('strong');
      name.textContent = vendor.storeName;
      const meta = document.createElement('span');
      meta.className = 'vendor-meta';
      meta.textContent = money(vendor.sales) + ' sales · ' + money(vendor.commission) + ' commission';
      row.append(name, meta);
      vendors.append(row);
    }

    const orders = byId('recent-orders');
    orders.replaceChildren();
    if (!data.recentOrders.length) {
      const row = orders.insertRow();
      const cell = row.insertCell();
      cell.colSpan = 5;
      cell.className = 'empty';
      cell.textContent = 'No orders yet.';
    }
    for (const order of data.recentOrders) {
      const row = orders.insertRow();
      for (const value of [order.orderNumber, text(order.status), text(order.paymentStatus), money(order.grandTotal), new Date(order.createdAt).toLocaleString()]) {
        row.insertCell().textContent = value;
      }
    }
  };

  const loadDashboard = async () => {
    byId('dashboard-error').textContent = '';
    const days = byId('period').value;
    try {
      const data = await request('/admin/dashboard?days=' + encodeURIComponent(days));
      render(data);
    } catch (error) {
      if (error.status === 401) return showLogin();
      byId('dashboard-error').textContent = error.message;
    }
  };

  const appendCell = (row, value) => {
    const cell = row.insertCell();
    if (Array.isArray(value)) {
      const primary = document.createElement('span');
      primary.className = 'record-primary';
      primary.textContent = value[0];
      const secondary = document.createElement('span');
      secondary.className = 'record-secondary';
      secondary.textContent = value[1];
      cell.append(primary, secondary);
    } else if (value && typeof value === 'object') {
      const button = document.createElement('button');
      button.className = 'table-action';
      button.textContent = value.label;
      button.dataset.action = value.action;
      button.dataset.id = value.id;
      cell.append(button);
    } else {
      cell.textContent = String(value ?? '—');
    }
  };

  const loadManagement = async () => {
    const config = views[currentView];
    if (!config) return;
    byId('dashboard-error').textContent = '';
    byId('manage-title').textContent = config.title;
    const search = byId('search-input').value.trim();
    const params = new URLSearchParams({ page: String(currentPage), limit: '20' });
    if (search) params.set('search', search);
    try {
      const result = await request(config.path + '?' + params);
      totalPages = Math.max(1, result.totalPages);
      const head = byId('manage-head');
      head.replaceChildren();
      for (const heading of config.headings) {
        const th = document.createElement('th');
        th.textContent = heading;
        head.append(th);
      }
      const body = byId('manage-body');
      body.replaceChildren();
      if (!result.items.length) {
        const row = body.insertRow();
        const cell = row.insertCell();
        cell.colSpan = config.headings.length;
        cell.className = 'empty';
        cell.textContent = 'No records found.';
      }
      for (const item of result.items) {
        const row = body.insertRow();
        for (const value of config.cells(item)) appendCell(row, value);
      }
      byId('page-summary').textContent = 'Page ' + result.page + ' of ' + totalPages + ' · ' + result.total + ' records';
      byId('page-prev').disabled = currentPage <= 1;
      byId('page-next').disabled = currentPage >= totalPages;
    } catch (error) {
      if (error.status === 401) return showLogin();
      byId('dashboard-error').textContent = error.message;
    }
  };

  const switchView = async (view) => {
    currentView = view;
    currentPage = 1;
    document.querySelectorAll('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.view === view));
    const overview = view === 'overview';
    byId('overview-panel').hidden = !overview;
    byId('manage-panel').hidden = overview;
    byId('period').closest('label').hidden = !overview;
    if (overview) await loadDashboard(); else await loadManagement();
  };

  byId('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    const errorNode = byId('login-error');
    errorNode.textContent = '';
    button.disabled = true;
    try {
      if (!csrfToken) await issueCsrf();
      const result = await request('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ email: byId('email').value, password: byId('password').value }),
      });
      if (result.mfaRequired) {
        mfaToken = result.mfaToken;
        byId('login-form').hidden = true;
        byId('mfa-form').hidden = false;
        byId('mfa-code').focus();
        return;
      }
      showDashboard(result.user);
      await loadDashboard();
    } catch (error) {
      errorNode.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });

  byId('mfa-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    const errorNode = byId('mfa-error');
    errorNode.textContent = '';
    button.disabled = true;
    try {
      const result = await request('/auth/login/mfa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ mfaToken, code: byId('mfa-code').value }),
      });
      showDashboard(result.user);
      await loadDashboard();
    } catch (error) {
      errorNode.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });

  byId('mfa-back').addEventListener('click', () => {
    byId('mfa-form').hidden = true;
    byId('login-form').hidden = false;
    byId('mfa-code').value = '';
  });
  byId('period').addEventListener('change', loadDashboard);
  byId('refresh').addEventListener('click', () => currentView === 'overview' ? loadDashboard() : loadManagement());
  document.querySelectorAll('.nav-item').forEach((item) => item.addEventListener('click', () => switchView(item.dataset.view)));
  byId('manage-search').addEventListener('submit', (event) => { event.preventDefault(); currentPage = 1; loadManagement(); });
  byId('page-prev').addEventListener('click', () => { if (currentPage > 1) { currentPage--; loadManagement(); } });
  byId('page-next').addEventListener('click', () => { if (currentPage < totalPages) { currentPage++; loadManagement(); } });
  byId('manage-body').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    button.disabled = true;
    byId('dashboard-error').textContent = '';
    try {
      await issueCsrf();
      const path = button.dataset.action === 'approve-vendor' ? '/admin/vendors/' + button.dataset.id + '/approve' : '/admin/products/' + button.dataset.id + '/approve';
      await request(path, { method: 'PATCH', headers: { 'X-CSRF-Token': csrfToken } });
      await loadManagement();
    } catch (error) {
      byId('dashboard-error').textContent = error.message;
      button.disabled = false;
    }
  });
  byId('logout').addEventListener('click', async () => {
    try {
      await issueCsrf();
      await request('/auth/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrfToken } });
    } finally {
      showLogin();
      byId('password').value = '';
      await issueCsrf().catch(() => {});
    }
  });

  (async () => {
    await issueCsrf().catch(() => {});
    try {
      const user = await request('/auth/me');
      showDashboard(user);
      await loadDashboard();
    } catch {
      showLogin();
    }
  })();
})();
`;
