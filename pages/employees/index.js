const api = require('../../services/api');
const { refreshPermissions, ensurePermission, PERMISSIONS, roleLabel } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');

const ROLE_OPTIONS = [
  { key: 'owner', label: '老板', desc: '全部权限，含员工与门店管理' },
  { key: 'staff', label: '员工', desc: '接车、报价、施工、结算、交车与案例公开' }
];

function roleOptions(selected) {
  const current = selected[0] || 'staff';
  return ROLE_OPTIONS.map((role) => Object.assign({}, role, { selected: role.key === current }));
}

Page({
  data: {
    hasAccess: false,
    loading: true,
    employees: [],
    showEditor: false,
    editingId: '',
    form: { name: '', phone: '' },
    roleOptions: roleOptions(['staff']),
    saving: false,
    invite: null,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onShow() {
    const perm = refreshPermissions(this);
    const hasAccess = perm.employeeManage;
    this.setData({
      hasAccess,
      showEditor: hasAccess ? this.data.showEditor : false,
      invite: hasAccess ? this.data.invite : null
    });
    if (hasAccess) this.loadEmployees();
    else this.setData({ loading: false, employees: [] });
  },

  onBack() {
    if (this.data.showEditor || this.data.invite) {
      this.closePanels();
      return;
    }
    wx.navigateBack();
  },

  async loadEmployees() {
    const perm = refreshPermissions(this);
    if (!perm.employeeManage) {
      this.setData({ hasAccess: false, loading: false, employees: [] });
      return;
    }
    this.setData({ hasAccess: true, loading: true });
    try {
      const result = await api.listEmployeesForManage();
      const employees = (result.employees || []).map((employee) => Object.assign({}, employee, {
        roleText: roleLabel(employee.roles),
        statusText: employee.status === 'active' ? '启用中' : '已停用',
        bindText: employee.wechatBound ? '微信已绑定' : '未绑定微信'
      }));
      this.setData({ employees, loading: false });
    } catch (error) {
      this.setData({ loading: false });
      wx.showToast({ title: error.message || '员工列表加载失败', icon: 'none' });
    }
  },

  ensureManage() {
    const allowed = ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE);
    if (!allowed) {
      this.setData({ hasAccess: false, employees: [], showEditor: false, invite: null });
    }
    return allowed;
  },

  closePanels() {
    this.setData({ showEditor: false, invite: null });
    validation.closeErrors(this);
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error, { offset: 160 });
  },

  openCreate() {
    if (!this.ensureManage()) return;
    this.setData({
      showEditor: true,
      editingId: '',
      form: { name: '', phone: '' },
      roleOptions: roleOptions(['staff'])
    });
  },

  openEdit(event) {
    if (!this.ensureManage()) return;
    const id = event.currentTarget.dataset.id;
    const employee = this.data.employees.find((item) => item.id === id);
    if (!employee) return;
    this.setData({
      showEditor: true,
      editingId: id,
      form: { name: employee.name || '', phone: employee.phone || '' },
      roleOptions: roleOptions(employee.roles || [])
    });
  },

  onFormInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`form.${field}`]: event.detail.value });
    validation.clearOnInput(this, event);
  },

  toggleRole(event) {
    const index = Number(event.currentTarget.dataset.index);
    const options = this.data.roleOptions.slice();
    if (!options[index]) return;
    this.setData({ roleOptions: options.map((role, position) => Object.assign({}, role, { selected: position === index })) });
  },

  async saveEmployee() {
    if (this.data.saving || !this.ensureManage()) return;
    const name = String(this.data.form.name || '').trim();
    const roles = this.data.roleOptions.filter((role) => role.selected).map((role) => role.key);
    const result = validation.collectErrors([
      { key: 'name', label: '员工姓名', target: 'employee-name' }
    ], { name });
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '员工资料待完善' });
    }
    this.setData({ saving: true });
    try {
      const payload = { name, phone: String(this.data.form.phone || '').trim(), roles };
      if (this.data.editingId) {
        await api.updateEmployee(this.data.editingId, payload);
        wx.showToast({ title: '资料已更新', icon: 'success' });
        this.setData({ showEditor: false, saving: false });
        await this.loadEmployees();
        return;
      }
      const created = await api.createEmployee(payload);
      wx.showToast({ title: '员工已新增', icon: 'success' });
      this.setData({ showEditor: false, saving: false });
      await this.loadEmployees();
      const employee = (created && created.employee) || { name };
      const loaded = this.data.employees.find((item) => item.id === employee.id) || employee;
      try {
        await this.openInvite(loaded);
      } catch (error) {
        wx.showModal({ title: '绑定码未生成', content: '员工已保存，请在卡片上点「绑定微信」重试。', showCancel: false });
      }
    } catch (error) {
      this.setData({ saving: false });
      wx.showModal({ title: '保存未完成', content: error.message || '请稍后重试', showCancel: false });
    }
  },

  async openInvite(employee) {
    const result = await api.createEmployeeInvite(employee.id);
    this.setData({ invite: Object.assign({}, result.invite, { employeeName: employee.name }) });
  },

  toggleStatus(event) {
    if (!this.ensureManage()) return;
    const id = event.currentTarget.dataset.id;
    const employee = this.data.employees.find((item) => item.id === id);
    if (!employee) return;
    const disabling = employee.status === 'active';
    wx.showModal({
      title: disabling ? '停用该员工？' : '重新启用？',
      content: disabling
        ? '停用后其微信会话立即失效，历史工单和操作记录会保留。'
        : '启用后该员工可重新使用原有微信登录。',
      confirmText: disabling ? '确认停用' : '确认启用',
      success: async (res) => {
        if (!res.confirm) return;
        try {
          await api.updateEmployee(id, { status: disabling ? 'disabled' : 'active' });
          wx.showToast({ title: '状态已更新', icon: 'success' });
          this.loadEmployees();
        } catch (error) {
          wx.showModal({ title: '操作未完成', content: error.message || '请稍后重试', showCancel: false });
        }
      }
    });
  },

  unbind(event) {
    if (!this.ensureManage()) return;
    const id = event.currentTarget.dataset.id;
    const employee = this.data.employees.find((item) => item.id === id);
    if (!employee) return;
    wx.showModal({
      title: '解除微信绑定？',
      content: `解除后 ${employee.name} 将无法用微信登录，需要重新绑定；历史记录不受影响。`,
      confirmText: '确认解绑',
      success: async (res) => {
        if (!res.confirm) return;
        try {
          await api.unbindEmployee(id);
          wx.showToast({ title: '已解绑', icon: 'success' });
          this.loadEmployees();
        } catch (error) {
          wx.showModal({ title: '解绑未完成', content: error.message || '请稍后重试', showCancel: false });
        }
      }
    });
  },

  createInvite(event) {
    if (!this.ensureManage()) return;
    const id = event.currentTarget.dataset.id;
    const employee = this.data.employees.find((item) => item.id === id);
    if (!employee) return;
    wx.showModal({
      title: '绑定微信？',
      content: `为 ${employee.name} 生成员工编号和绑定码，发给员工本人即可绑定。`,
      confirmText: '生成',
      success: async (res) => {
        if (!res.confirm) return;
        try {
          await this.openInvite(employee);
          this.loadEmployees();
        } catch (error) {
          wx.showModal({ title: '生成失败', content: error.message || '请稍后重试', showCancel: false });
        }
      }
    });
  },

  copyInvite() {
    if (!this.data.invite) return;
    const invite = this.data.invite;
    wx.setClipboardData({
      data: `员工编号：${invite.employeeId}\n一次性绑定码：${invite.bindCode}\n请在 24 小时内使用，绑定后立即失效。`,
      success: () => wx.showToast({ title: '账号与绑定码已复制', icon: 'none' })
    });
  },

  closeInvite() {
    this.setData({ invite: null });
  },

  noop() {}
});
