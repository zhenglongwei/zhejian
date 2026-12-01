const {
  fetchMerchantProfile,
  MERCHANT_STATUS,
} = require('../../services/merchant')
const {
  createMerchantServiceAlbum,
  decodeMerchantVin,
} = require('../../services/merchant-service-album')
const {
  normalizeVinInput,
  isValidVin,
  validateCreateSheet,
} = require('../../utils/merchant-album-create-sheet')

const EMPTY_FORM = {
  plate: '',
  vin: '',
  vehicleBrand: '',
  vehicleSeries: '',
  vehicleYear: '',
  userPhone: '',
}

Component({
  properties: {
    show: {
      type: Boolean,
      value: false,
    },
  },

  data: {
    form: { ...EMPTY_FORM },
    // 车架号单独用扁平字段绑定输入框，避免自定义组件内 input 对嵌套路径
    // form.vin 的 value 绑定在输入过程中与逻辑层 data 失步（显示 17 位但 data
    // 仍是旧值，导致提交永远判为不足 17 位，关闭弹窗重建组件才恢复）。
    vinValue: '',
    decodedVehicle: null,
    vehicleHint: '',
    submitting: false,
    storeId: '',
    storeName: '',
  },

  lifetimes: {
    attached() {
      if (this.properties.show) this.ensureStore()
    },
  },

  observers: {
    show(visible) {
      if (visible) this.ensureStore()
    },
  },

  methods: {
    noop() {},

    onClose() {
      if (this.data.submitting) return
      this.triggerEvent('close')
    },

    async ensureStore() {
      if (this.data.storeId) return
      const profile = await fetchMerchantProfile()
      if (!profile || profile.status !== MERCHANT_STATUS.APPROVED) {
        wx.showToast({ title: '请先完成入驻', icon: 'none' })
        this.triggerEvent('close')
        return
      }
      this.setData({
        storeId: profile.storeId || '',
        storeName: profile.storeName || '',
      })
    },

    onInput(e) {
      const { field } = e.currentTarget.dataset
      let value = e.detail.value
      // 车牌号输入时实时规范化：字母大写、去空白。
      if (field === 'plate') {
        value = String(value || '').replace(/\s+/g, '').toUpperCase()
        this.setData({ [`form.${field}`]: value })
        return
      }
      // 车架号：输入时实时规范化（去空白 + 大写 + 截断 17 位），
      // 车架号标准就是 17 位，不允许多输；return 规范化值会同步替换输入框内容，
      // 扁平字段 vinValue 保证显示值与 data 始终一致，不会失步。
      if (field === 'vin') {
        const cleaned = normalizeVinInput(value).slice(0, 17)
        this.setData({ vinValue: cleaned }, () => {
          if (cleaned.length === 17) this.tryDecodeVin(cleaned)
          else this.setData({ decodedVehicle: null, vehicleHint: '' })
        })
        return cleaned
      }
      this.setData({ [`form.${field}`]: value })
    },

    onVinBlur() {
      // 失焦时统一规范化：去空白 + 大写，让显示值落到提交口径。
      const raw = this.data.vinValue
      const cleaned = normalizeVinInput(raw)
      if (cleaned === raw) return
      this.setData({ vinValue: cleaned }, () => {
        if (cleaned.length === 17) this.tryDecodeVin(cleaned)
        else this.setData({ decodedVehicle: null, vehicleHint: '' })
      })
    },

    openVehicleScan(mode) {
      wx.navigateTo({
        url: `/packageMerchant/pages/album/vehicle-scan/index?mode=${mode}`,
        events: {
          vehicleScanResult: (data) => {
            const patch = {}
            if (data && data.plate) patch['form.plate'] = data.plate
            if (data && data.vin) patch.vinValue = data.vin
            const hints = (data && data.vehicleHints) || {}
            this.setData(patch, () => {
              if (data && data.vin) this.tryDecodeVin(normalizeVinInput(data.vin), hints)
              else if (hints.brand || hints.series) this.applyVehicleHints(hints)
            })
          },
        },
      })
    },

    onScanPlate() {
      this.openVehicleScan('plate')
    },

    onScanVin() {
      this.openVehicleScan('vin')
    },

    applyDecodedFields(vehicle = {}) {
      const patch = {}
      if (vehicle.brand) patch['form.vehicleBrand'] = String(vehicle.brand).trim()
      if (vehicle.series) patch['form.vehicleSeries'] = String(vehicle.series).trim()
      const year = String(vehicle.modelYear || vehicle.year || '').trim()
      if (year) patch['form.vehicleYear'] = year
      if (Object.keys(patch).length) this.setData(patch)
    },

    applyVehicleHints(hints = {}, vin = '') {
      const vehicle = { ...(this.data.decodedVehicle || {}), ...hints }
      if (vin) vehicle.vin = vin
      this.setData({ decodedVehicle: vehicle, vehicleHint: '' })
      this.applyDecodedFields(vehicle)
    },

    async tryDecodeVin(vin, fallbackHints = {}) {
      const normalized = normalizeVinInput(vin)
      // 先按 VIN 编码规则本地校验，不合法就不调用付费解析接口
      if (!isValidVin(normalized)) {
        this.setData({
          decodedVehicle: normalized ? { vin: normalized, ...(fallbackHints || {}) } : null,
          vehicleHint: '车架号格式不合法，请核对后重新填写',
        })
        if (fallbackHints && (fallbackHints.brand || fallbackHints.series)) {
          this.applyDecodedFields(fallbackHints)
        }
        return
      }
      try {
        const data = await decodeMerchantVin(normalized)
        const vehicle = { ...(fallbackHints || {}), ...((data && data.vehicle) || {}) }
        vehicle.vin = normalized
        this.setData({ decodedVehicle: vehicle, vehicleHint: '' })
        this.applyDecodedFields(vehicle)
      } catch (e) {
        if (fallbackHints && (fallbackHints.brand || fallbackHints.series)) {
          this.applyVehicleHints(fallbackHints, normalized)
          return
        }
        this.setData({
          decodedVehicle: { vin: normalized, ...(fallbackHints || {}) },
          vehicleHint: '未解析到车型，请手工填写',
        })
      }
    },

    onCreateFromText() {
      if (this.data.submitting) return
      this.triggerEvent('close')
      wx.navigateTo({ url: '/packageMerchant/pages/tools/wechat-archive/index' })
    },

    async onSubmit() {
      if (this.data.submitting) return
      // 车架号取扁平字段 vinValue，与输入框显示值严格一致
      const form = { ...this.data.form, vin: this.data.vinValue }
      // [调试] 定位车架号输入失步：确认提交时逻辑层读到的真实值
      console.log('[create-sheet] submit', {
        vinValue: this.data.vinValue,
        vinValueLen: String(this.data.vinValue || '').length,
        normalizedLen: normalizeVinInput(this.data.vinValue).length,
      })
      const checked = validateCreateSheet(form)
      if (!checked.ok) {
        if (/车架号/.test(checked.message)) {
          console.warn('[create-sheet] 车架号校验失败', {
            vinValue: this.data.vinValue,
            formVin: this.data.form.vin,
          })
        }
        wx.showToast({ title: checked.message, icon: 'none' })
        return
      }
      if (!this.data.storeId) await this.ensureStore()
      if (!this.data.storeId) return

      const vehicle = {
        ...(this.data.decodedVehicle || {}),
        plate: checked.plate,
        brand: checked.vehicleBrand,
        series: checked.vehicleSeries,
      }
      if (checked.vehicleYear) vehicle.modelYear = checked.vehicleYear
      if (checked.vin) vehicle.vin = checked.vin

      const payload = {
        storeId: this.data.storeId,
        storeName: this.data.storeName,
        vehicle,
      }
      if (checked.userPhone) payload.userPhone = checked.userPhone

      this.setData({ submitting: true })
      try {
        const album = await createMerchantServiceAlbum(payload)
        if (!album || !album.albumId) throw new Error('创建失败')
        this.setData({ form: { ...EMPTY_FORM }, vinValue: '', decodedVehicle: null, vehicleHint: '' })
        wx.redirectTo({
          url: `/packageMerchant/pages/repair-flow/index?albumId=${album.albumId}`,
        })
      } catch (e) {
        wx.showToast({ title: (e && e.message) || '创建失败', icon: 'none' })
      } finally {
        this.setData({ submitting: false })
      }
    },
  },
})
