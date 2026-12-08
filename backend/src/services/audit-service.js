function recordAudit(tx, options) {
  const auth = options.auth;
  return tx.auditTrail.create({
    data: {
      storeId: auth.storeId,
      orderId: options.orderId || null,
      actorId: options.actorId === undefined ? auth.employeeId : options.actorId,
      actorName: options.actorName || auth.actorName,
      action: options.action,
      text: options.text,
      channel: options.channel || 'merchant'
    }
  });
}

module.exports = { recordAudit };
