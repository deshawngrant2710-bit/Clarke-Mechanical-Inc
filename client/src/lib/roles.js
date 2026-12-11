import {
  LayoutDashboard, Users, Briefcase, Calendar, FileText,
  Package, UserCog, ClipboardList, Settings, LayoutList, Clock, ClipboardCheck, MessagesSquare, BarChart3, Columns3, CreditCard, Sparkles, Map, BookOpen, Wallet, ShoppingCart, CheckSquare, UserCircle, Smartphone, RefreshCw, Filter, Receipt, Mail, FileSignature, Flame, Award, Landmark, FileStack, HardHat, Phone, Bot, NotebookPen,
} from 'lucide-react';

export const STAFF = ['admin', 'office', 'technician'];

// Single source of truth for nav + access control. `roles` = who may see/reach each item.
export const NAV_GROUPS = [
  {
    label: 'Field',
    items: [
      { to: '/field', label: 'Field Mode', icon: Smartphone, roles: ['technician'] },
    ],
  },
  {
    label: 'Overview',
    items: [
      { to: '/', label: 'Dashboard', icon: LayoutDashboard, roles: STAFF },
      { to: '/notes', label: 'Notes', icon: NotebookPen, roles: [...STAFF, 'leads'] },
      { to: '/tasks', label: 'To-Do', icon: CheckSquare, roles: ['admin', 'office'] },
      { to: '/sync', label: 'Sync', icon: RefreshCw, roles: STAFF },
      { to: '/assistant', label: 'Assistant', icon: Sparkles, roles: ['admin', 'office'] },
    ],
  },
  {
    label: 'Operations',
    items: [
      { to: '/customers', label: 'Customers', icon: Users, roles: ['admin', 'office', 'leads'] },
      { to: '/pipeline', label: 'Pipeline', icon: Filter, roles: ['admin', 'office', 'leads'] },
      { to: '/points', label: 'Points', icon: Award, roles: ['admin', 'office', 'leads'] },
      { to: '/support', label: 'Support', icon: MessagesSquare, roles: ['admin', 'office'] },
      { to: '/messages', label: 'Messages & Calls', icon: Phone, roles: ['admin', 'office'] },
      { to: '/jobs', label: 'Jobs', icon: Briefcase, roles: STAFF },
      { to: '/dispatch', label: 'Dispatch', icon: Columns3, roles: ['admin', 'office'] },
      { to: '/schedule', label: 'Schedule', icon: Calendar, roles: STAFF },
      { to: '/route', label: 'Route', icon: Map, roles: STAFF },
      { to: '/inspections', label: 'Inspections', icon: ClipboardCheck, roles: STAFF },
      { to: '/installations', label: 'Installations', icon: HardHat, roles: STAFF },
      { to: '/time-clock', label: 'Time Clock', icon: Clock, roles: STAFF },
    ],
  },
  {
    label: 'Billing',
    items: [
      { to: '/invoices', label: 'Invoices', icon: FileText, roles: ['admin', 'office'] },
      { to: '/payments', label: 'Payments', icon: CreditCard, roles: ['admin', 'office'] },
      { to: '/receipts', label: 'Receipts', icon: Receipt, roles: ['admin', 'office'] },
      { to: '/email-log', label: 'Email Log', icon: Mail, roles: ['admin', 'office'] },
      { to: '/quotes', label: 'Quotes', icon: ClipboardList, roles: ['admin', 'office'] },
      { to: '/proposals', label: 'Proposals', icon: FileSignature, roles: ['admin', 'office'] },
      { to: '/boiler-contracts', label: 'Boiler Contracts', icon: Flame, roles: ['admin', 'office'] },
      { to: '/price-book', label: 'Price Book', icon: BookOpen, roles: ['admin', 'office'] },
      { to: '/service-pricing', label: 'Service Pricing', icon: BookOpen, roles: ['admin', 'office'] },
      { to: '/vendor-bills', label: 'Vendor Bills', icon: FileStack, roles: ['admin', 'office'] },
      { to: '/banking', label: 'Banking', icon: Landmark, roles: ['admin', 'office'] },
      { to: '/reports', label: 'Financial Reports', icon: BarChart3, roles: ['admin', 'office'] },
      { to: '/payroll', label: 'Payroll', icon: Wallet, roles: ['admin'] },
    ],
  },
  {
    label: 'Resources',
    items: [
      { to: '/inventory', label: 'Inventory', icon: Package, roles: ['admin', 'office'] },
      { to: '/purchasing', label: 'Purchasing', icon: ShoppingCart, roles: ['admin', 'office'] },
      { to: '/employees', label: 'Team', icon: UserCog, roles: ['admin'] },
    ],
  },
  {
    label: 'System',
    items: [
      { to: '/system-check', label: 'Clarke Mechanical Bot', icon: Bot, roles: ['admin'] },
      { to: '/settings', label: 'Settings', icon: Settings, roles: ['admin'] },
    ],
  },
  {
    label: 'My Account',
    items: [
      { to: '/account', label: 'My Account', icon: UserCircle, roles: [...STAFF, 'customer', 'leads'] },
      { to: '/portal', label: 'My Portal', icon: LayoutList, roles: ['customer'] },
    ],
  },
];

const ALL_ITEMS = NAV_GROUPS.flatMap(g => g.items);

// Nav groups visible to a role (empty groups removed).
export function navGroupsForRole(role) {
  return NAV_GROUPS
    .map(g => ({ ...g, items: g.items.filter(i => i.roles.includes(role)) }))
    .filter(g => g.items.length > 0);
}

// The landing route for a role. Customers land on their portal home (not the
// shared "My Account" page, which happens to be the first nav item they can see).
const HOME_BY_ROLE = { customer: '/portal', technician: '/field', leads: '/points' };
export function homeForRole(role) {
  if (HOME_BY_ROLE[role]) return HOME_BY_ROLE[role];
  const first = ALL_ITEMS.find(i => i.roles.includes(role));
  return first ? first.to : '/portal';
}

// --- Mobile bottom-nav (app only): the most-used areas per role ---
const ITEM_BY_PATH = Object.fromEntries(ALL_ITEMS.map(i => [i.to, i]));
const BOTTOM_PRIMARY = {
  admin:      ['/', '/jobs', '/schedule', '/invoices'],
  office:     ['/', '/jobs', '/schedule', '/invoices'],
  technician: ['/field', '/jobs', '/schedule', '/time-clock'],
  leads:      ['/pipeline', '/customers', '/points'],
  customer:   ['/portal'],
};
// Returns the item objects (to/label/icon) for a role's bottom bar, access-checked.
export function bottomNavForRole(role) {
  return (BOTTOM_PRIMARY[role] || [])
    .map(p => ITEM_BY_PATH[p])
    .filter(i => i && i.roles.includes(role));
}

// Utility routes any signed-in user may reach (not shown in the sidebar).
const OPEN_ROUTES = ['/account', '/more', '/about', '/refer', '/addresses', '/notifications', '/security', '/appointments', '/billing', '/my-proposals', '/my-contracts'];

// May this role open this pathname? Detail routes inherit their base (e.g. /jobs/123 → /jobs).
export function canAccess(role, pathname) {
  if (OPEN_ROUTES.some(r => pathname === r || pathname.startsWith(r + '/'))) return true;
  if (pathname === '/') return ALL_ITEMS.find(i => i.to === '/').roles.includes(role);
  const item = ALL_ITEMS.find(i => i.to !== '/' && (pathname === i.to || pathname.startsWith(i.to + '/')));
  if (!item) return false;
  return item.roles.includes(role);
}
