-- 竣工出厂合格证「未签发」说明的门店级默认值：竣工页选择未签发时自动带出，店员可改。
-- 历史门店为空字符串，竣工页继续按本机上次留档与手工填写降级。
ALTER TABLE `Store`
  ADD COLUMN `certificateNoteDefault` VARCHAR(200) NOT NULL DEFAULT '';
