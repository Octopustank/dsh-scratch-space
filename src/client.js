/**
 * Hand-written web client bundle (lazy-CJS factory, no bundler). Copied verbatim
 * to lib/client.js. React + native primitives (Switch/SegmentedControl/Button)
 * shell-provided; slots/configForms/locale injected. Native row layout. Switch
 * and retention presets flip optimistically; preset commits are debounced and
 * coalesced to one in-flight write, with the latest click owning the displayed
 * value until its own write settles. Custom mode reveals a staged detail
 * inheriting the saved values (stable thanks to debounce); days are integer-only
 * (unit conversion rounds, fixing the decimal
 * round-trip bug). Confirm active only when dirty+valid (已保存 after save);
 * Cancel discards unsaved edits back to the saved values (已取消). Inactive
 * buttons grayed via a pointer-events wrapper, no disabled cursor.
 */
window.__ModuleLoader__.load({
  id: 'dsh-scratch-space',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var ui = require('@deepseek-ai/dsh-client-ui-primitives')
    var h = React.createElement
    var NS = 'dsh-scratch-space'
    var inject = ['slots', 'configForms', 'locale']

    var MESSAGES = {
      en: {
        sectionLabel: 'Scratch space',
        autoCleanup: 'Auto cleanup', autoCleanupHint: 'Clean directories of inactive sessions automatically; orphaned directories age from creation.',
        retention: 'Retention', retentionHint: 'How long a session may be inactive before its directory is cleaned; directories with no session record age from creation.',
        day1: '1 day', day3: '3 days', day7: '7 days', custom: 'Custom',
        retentionCustom: 'Custom retention', sweep: 'Sweep interval', sweepHint: 'How often cleanup scans run.',
        unitDay: 'days', unitHour: 'hours', confirm: 'Confirm', cancel: 'Cancel',
        saved: 'Saved', saving: 'Saving…',
        loading: 'Reading host settings…', unavailable: 'This host does not serve the namespace.', readOnly: 'Read-only connection.',
      },
      zh: {
        sectionLabel: '临时工作区',
        autoCleanup: '自动清理', autoCleanupHint: '自动清理闲置会话的目录；查无会话记录的按创建时间清理。',
        retention: '保留时长', retentionHint: '会话闲置多久后清理其目录；查无会话记录的按创建时间算同样时长。',
        day1: '1天', day3: '3天', day7: '7天', custom: '自定义',
        retentionCustom: '自定义保留时长', sweep: '扫描间隔', sweepHint: '清理扫描的运行频率。',
        unitDay: '天', unitHour: '小时', confirm: '确认', cancel: '取消',
        saved: '已保存', saving: '保存中…',
        loading: '正在读取宿主配置…', unavailable: '宿主未提供该命名空间。', readOnly: '当前连接只读。',
      },
    }

    // The control keeps its natural width, so the row wraps instead of
    // squeezing the text column to one character per line on narrow panels.
    var rowStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px 24px', padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2))' }
    var rowLabelStyle = { flex: '1 1 200px', minWidth: '200px' }
    var titleStyle = { fontSize: '14px', lineHeight: '20px', color: 'var(--dsw-alias-label-primary, inherit)' }
    var descStyle = { marginTop: '4px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.85 }
    var inputStyle = { width: '96px', boxSizing: 'border-box', padding: '6px 8px', fontSize: '13px', borderRadius: '6px', border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', font: 'inherit' }
    var detailStyle = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '12px 0' }
    var fieldRowStyle = { display: 'flex', alignItems: 'center', gap: '8px' }
    var footerStyle = { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px', paddingTop: '4px' }

    var PRESETS = [ { value: 24, key: 'day1' }, { value: 72, key: 'day3' }, { value: 168, key: 'day7' } ]
    function presetKey(hours) { for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].value === hours) return PRESETS[i].key; return null }
    function row(label, hint, control, key) {
      return h('div', { style: rowStyle, key: key },
        h('div', { style: rowLabelStyle }, h('div', { style: titleStyle }, label), hint ? h('div', { style: descStyle }, hint) : null), control)
    }
    // A segmented control positions its indicator by equal-column arithmetic, so
    // a flex row must not shrink it: below the natural width the grid columns
    // stop being equal and the indicator drifts off the selected segment.
    function fixedWidth(control) {
      return h('span', { style: { display: 'inline-flex', flexShrink: 0, marginLeft: 'auto' } }, control)
    }
    function unitOptions(t) { return [ { value: 'd', label: t('unitDay') }, { value: 'h', label: t('unitHour') } ] }
    function toHours(val, unit) { var n = Number(val); return Number.isInteger(n) && n >= 1 ? n * (unit === 'd' ? 24 : 1) : null }
    function fromHours(hours) { var u = hours % 24 === 0 ? 'd' : 'h'; return { value: String(u === 'd' ? hours / 24 : hours), unit: u } }
    function roundDay(v) { if (v === '') return v; var n = Number(v); return Number.isFinite(n) ? String(Math.max(1, Math.round(n))) : v }
    function grayWrap(active, btn) {
      return h('span', { style: { display: 'inline-flex', opacity: active ? 1 : 0.45, pointerEvents: active ? 'auto' : 'none', cursor: active ? 'pointer' : 'default' } }, btn)
    }

    /** Staged custom detail inheriting saved values; integer days; Confirm/Cancel. */
    function CustomDetails(props) {
      var snap = props.snap, t = props.t, form = props.form, disabled = props.disabled
      // Baseline = saved values captured at entry, decoupled from the settling
      // snapshot so rapid preset switching cannot flicker the Confirm state.
      var baseState = React.useState(function () { return { idle: snap.value.idleHours, sweep: snap.value.sweepHours } })
      var base = baseState[0], setBase = baseState[1]
      var init = function () {
        var i = fromHours(base.idle), s = fromHours(base.sweep)
        return { iv: i.value, iu: i.unit, sv: s.value, su: s.unit }
      }
      var st = React.useState(init)
      var d = st[0], setD = st[1]
      var svState = React.useState(false)
      var saving = svState[0], setSaving = svState[1]
      var ntState = React.useState(null)
      var notice = ntState[0], setNotice = ntState[1]
      var mounted = React.useRef(true)
      React.useEffect(function () { return function () { mounted.current = false } }, [])
      var patch = function (p) { setNotice(null); setD(Object.assign({}, d, p)) }
      var changeUnit = function (which, u) {
        var val = which === 'i' ? d.iv : d.sv, unit = which === 'i' ? d.iu : d.su
        var n = Number(val)
        var hrs = Number.isFinite(n) && n >= 1 ? n * (unit === 'd' ? 24 : 1) : null
        // Round to integer days (and integer hours) so unit round-trips never leave decimals.
        var next = hrs == null ? val : (u === 'd' ? String(Math.max(1, Math.round(hrs / 24))) : String(Math.round(hrs)))
        patch(which === 'i' ? { iu: u, iv: next } : { su: u, sv: next })
      }
      var ih = toHours(d.iv, d.iu), sh = toHours(d.sv, d.su)
      var valid = ih != null && sh != null
      var dirty = ih !== base.idle || sh !== base.sweep
      var confirmActive = !disabled && valid && dirty && !saving
      var cancelActive = !disabled && dirty && !saving
      var confirm = function () {
        if (!confirmActive) return
        setSaving(true); setNotice('saving')
        Promise.all([form.set('idleHours', ih), form.set('sweepHours', sh)]).then(function (res) {
          if (!mounted.current) return
          setSaving(false)
          if (res[0] && res[1]) { setBase({ idle: ih, sweep: sh }); setNotice('saved') } else { setNotice(null) }
        })
      }
      var cancel = function () { if (!cancelActive) return; setD(init()); setNotice(null) }
      var numField = function (label, val, unit, onVal, onUnit) {
        return h('div', { style: fieldRowStyle },
          h('div', { style: Object.assign({}, titleStyle, { flex: '1' }) }, label),
          h('input', { type: 'number', min: 1, step: 1, value: val, disabled: disabled, style: inputStyle, 'aria-label': label,
            onChange: function (e) { onVal(e.currentTarget.value) } }),
          fixedWidth(h(ui.SegmentedControl, { value: unit, disabled: disabled, options: unitOptions(t), onChange: onUnit })))
      }
      return h('div', { style: detailStyle },
        numField(t('retentionCustom'), d.iv, d.iu, function (v) { patch({ iv: d.iu === 'd' ? roundDay(v) : v }) }, function (u) { changeUnit('i', u) }),
        h('div', null,
          numField(t('sweep'), d.sv, d.su, function (v) { patch({ sv: d.su === 'd' ? roundDay(v) : v }) }, function (u) { changeUnit('s', u) }),
          h('div', { style: descStyle }, t('sweepHint'))),
        h('div', { style: footerStyle },
          h('span', { style: Object.assign({}, descStyle, { marginTop: 0, marginRight: 'auto' }) }, notice ? t(notice) : ''),
          grayWrap(cancelActive, h(ui.Button, { variant: 'outline', size: 'sm', onClick: cancel }, t('cancel'))),
          grayWrap(confirmActive, h(ui.Button, { variant: 'primary', size: 'sm', onClick: confirm }, t('confirm')))))
    }

    function Section(props) {
      var form = props.form, t = props.t
      var snapState = React.useState(function () { return form.getSnapshot() })
      var snap = snapState[0], setSnap = snapState[1]
      var pendState = React.useState(null)
      var pending = pendState[0], setPending = pendState[1]
      var busyState = React.useState(false)
      var busy = busyState[0], setBusy = busyState[1]
      var idlePendState = React.useState(null)
      var idlePending = idlePendState[0], setIdlePending = idlePendState[1]
      var custState = React.useState(function () { var s = form.getSnapshot(); return s.value ? presetKey(s.value.idleHours) == null : false })
      var customSelected = custState[0], setCustomSelected = custState[1]
      var segTimer = React.useRef(null)
      var alive = React.useRef(true)
      var presetDesired = React.useRef(null)
      var presetWriting = React.useRef(false)
      React.useEffect(function () {
        setSnap(form.getSnapshot())
        return form.subscribe(function () { setSnap(form.getSnapshot()) })
      }, [form])
      React.useEffect(function () { if (pending != null && snap.value && snap.value.autoCleanup === pending) setPending(null) }, [snap, pending])
      React.useEffect(function () {
        alive.current = true
        return function () {
          alive.current = false
          if (segTimer.current) { clearTimeout(segTimer.current); segTimer.current = null }
          var target = presetDesired.current
          presetDesired.current = null
          if (target != null) void form.set('idleHours', target)
        }
      }, [form])

      if (snap.status === 'loading') return h('div', { style: descStyle }, t('loading'))
      if (snap.status === 'unavailable' || snap.value === undefined) return h('div', { style: descStyle }, t('unavailable'))
      var v = snap.value
      var writable = snap.writable === true
      var disabled = !writable || v.autoCleanup !== true

      var writePreset = function (target, attempts) {
        presetWriting.current = true
        form.set('idleHours', target).then(function (ok) {
          presetWriting.current = false
          if (!alive.current) return
          if (presetDesired.current != null) { flushPreset(); return }
          if (!ok && attempts > 0) { writePreset(target, attempts - 1); return }
          var latest = form.getSnapshot()
          if (latest && latest.value) setSnap(latest)
          setIdlePending(null)
        }).catch(function () {
          presetWriting.current = false
          if (!alive.current) return
          if (presetDesired.current != null) { flushPreset(); return }
          setIdlePending(null)
        })
      }
      var flushPreset = function () {
        if (!alive.current || presetWriting.current) return
        var target = presetDesired.current
        if (target == null) return
        presetDesired.current = null
        writePreset(target, 1)
      }

      var onCleanup = function (next) {
        if (!writable || busy) return
        setPending(next); setBusy(true)
        form.set('autoCleanup', next).then(function (ok) { if (!ok) setPending(null); setBusy(false) })
      }
      var cleanupChecked = pending != null ? pending : v.autoCleanup === true

      var effIdle = idlePending != null ? idlePending : v.idleHours
      var pk = presetKey(effIdle)
      var isCustom = customSelected || pk == null
      var segValue = isCustom ? 'custom' : pk
      var onSeg = function (val) {
        if (disabled) return
        if (segTimer.current) { clearTimeout(segTimer.current); segTimer.current = null }
        if (val === 'custom') {
          presetDesired.current = null
          setIdlePending(null)
          setCustomSelected(true)
          return
        }
        setCustomSelected(false)
        for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].key === val) {
          var pv = PRESETS[i].value
          presetDesired.current = pv
          setIdlePending(pv)
          segTimer.current = setTimeout(function () {
            segTimer.current = null
            flushPreset()
          }, 150)
        }
      }
      var segOptions = PRESETS.map(function (p) { return { value: p.key, label: t(p.key) } }).concat([{ value: 'custom', label: t('custom') }])

      return h('div', null,
        row(t('autoCleanup'), t('autoCleanupHint'),
          h(ui.Switch, { checked: cleanupChecked, label: t('autoCleanup'), disabled: !writable || busy, onChange: onCleanup }), 'cleanup'),
        row(t('retention'), t('retentionHint'),
          fixedWidth(h(ui.SegmentedControl, { id: 'scratch-retention', label: t('retention'), value: segValue, disabled: disabled, options: segOptions, onChange: onSeg })), 'retention'),
        isCustom ? h(CustomDetails, { snap: snap, t: t, form: form, disabled: disabled }) : null,
        writable ? null : h('div', { style: descStyle }, t('readOnly')))
    }

    function apply(ctx) {
      var locale = ctx.locale
      var t = locale.bind(NS)
      ctx.effect(function () {
        var ds = ['en', 'zh'].map(function (id) { return locale.register(NS, id, MESSAGES[id]) })
        return function () { ds.forEach(function (d) { d() }) }
      }, 'scratch-space: dictionaries')
      var form = ctx.configForms.get(NS)
      var register = function () {
        return ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section', id: NS, order: 56,
            label: function () { return t('sectionLabel') }, locale: NS,
            inject: function () { return { form: form, t: t } },
          }, Section)
        })
      }
      ctx.effect(function () { return ctx.configForms.whileServed([NS], register) }, 'scratch-space: settings section')
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
