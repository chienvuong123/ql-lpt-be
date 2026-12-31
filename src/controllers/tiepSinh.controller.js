const service = require("../services/tiepSinh.service");
const mauDon = require("../services/tiepSinhMauDon.service");
const ocr = require("../services/tiepSinhOcr.service");
const keToan = require("../services/keToanTiepSinh.service");
const xepLop = require("../services/xepLop.service");
const lopHocVien = require("../services/lopHocVien.service");
const xepLopOto = require("../services/xepLopOto.service");
const tienDo = require("../services/tienDoLop.service");
const giaoVien = require("../services/giaoVien.service");
const responseHelper = require("../helpers/response.helper");
const jwt = require("jsonwebtoken");

// Tên người thao tác do FE gửi lên (giống các màn khác, chưa dùng JWT)
const nguoiThaoTac = (req) => {
  const raw = req.headers["x-user-name"];
  if (!raw) return req.body?.nguoi || null;
  try {
    return decodeURIComponent(String(raw)).slice(0, 255);
  } catch {
    return String(raw).slice(0, 255);
  }
};

// Chỉ tài khoản admin (Quản trị hệ thống) — đọc role từ token đăng nhập (Authorization: Bearer ...)
const canAdmin = (req, viec) => {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  let role = null;
  try {
    role = token ? jwt.verify(token, process.env.JWT_SECRET)?.role : null;
  } catch {
    role = null;
  }
  if (role !== "admin") throw Object.assign(new Error(`Chỉ tài khoản admin mới được ${viec}`), { status: 403, statusCode: 403 });
};

const wrap = (fn, message) => async (req, res, next) => {
  try {
    const data = await fn(req);
    return responseHelper.success(res, data, message);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  list: async (req, res, next) => {
    try {
      const { data, pagination } = await service.list(req.query);
      return responseHelper.pagination(res, data, pagination, "Lấy danh sách hồ sơ thành công");
    } catch (err) {
      next(err);
    }
  },
  // Phòng kế toán: thu phí hồ sơ đã nộp KT
  ktList: async (req, res, next) => {
    try {
      const { data, dem, pagination } = await keToan.danhSach(req.query);
      return res.json({ success: true, message: "Lấy danh sách thu phí thành công", data, dem, pagination });
    } catch (err) {
      next(err);
    }
  },
  ktThongKe: wrap((req) => keToan.thongKe(req.query), "Lấy thống kê kế toán thành công"),
  ktDemCanXuLy: wrap(() => keToan.demCanXuLy(), "Lấy số việc kế toán cần xử lý thành công"),
  ktSoPhieu: wrap(() => keToan.xemSoPhieu(), "Lấy số phiếu thu thành công"),
  ktChiTiet: wrap((req) => keToan.chiTiet(req.params.id), "Lấy thông tin học viên thành công"),
  ktDot: wrap((req) => keToan.danhSachDot(req.query), "Lấy danh sách đợt gửi thành công"),
  ktPhieuThuDot: wrap((req) => keToan.phieuThuCacDot(req.query), "Lấy phiếu thu đã thu thành công"),
  ktChiTietDot: wrap((req) => keToan.chiTietDot(req.params.id, req.query), "Lấy đợt gửi thành công"),
  ktDuyetDot: wrap((req) => keToan.duyetDot(req.params.id, req.body, nguoiThaoTac(req)), "Đã duyệt thu"),
  ktDuyetBoHoc: wrap((req) => keToan.duyetBoHoc(req.params.id, req.body, nguoiThaoTac(req)), "Đã duyệt học viên bỏ học"),
  ktChuyenHang: wrap((req) => keToan.danhSachChuyenHang(req.query), "Lấy danh sách chuyển hạng thành công"),
  ktDuyetChuyenHang: wrap((req) => keToan.duyetChuyenHang(req.params.id, req.body, nguoiThaoTac(req)), "Đã duyệt chuyển hạng"),
  ktThuPhi: wrap((req) => keToan.thuPhi(req.params.id, req.body, nguoiThaoTac(req)), "Đã xác nhận thu phí"),
  ktThuGop: wrap((req) => keToan.thuGop(req.body, nguoiThaoTac(req)), "Đã lập phiếu thu gộp"),
  ktLichSuXuLy: wrap((req) => keToan.lichSuXuLy(req.query)),
  ktHoanTac: wrap((req) => keToan.hoanTacThu(req.params.id, req.body, nguoiThaoTac(req)), "Đã hoàn tác lần thu"),
  ktPhieuHoanTac: wrap((req) => keToan.phieuDaHoanTac(req.params.id), "Lấy phiếu đã hoàn tác thành công"),
  // Bảng giá theo thời gian áp dụng (chỉ Phòng Kế toán cài đặt)
  ktBangGia: wrap((req) => service.danhSachBangGia(req.query), "Lấy bảng giá thành công"),
  ktLichSuBangGia: wrap((req) => service.lichSuBangGia(req.query), "Lấy lịch sử bảng giá thành công"),
  ktThemBangGia: wrap((req) => service.themBangGia(req.body, nguoiThaoTac(req)), "Đã thêm bảng giá mới"),
  ktSuaBangGia: wrap((req) => service.suaBangGia(req.params.id, req.body, nguoiThaoTac(req)), "Đã cập nhật bảng giá"),
  ktXoaBangGia: wrap((req) => service.xoaBangGia(req.params.id, nguoiThaoTac(req)), "Đã xoá bảng giá"),
  ktChietKhau: wrap((req) => keToan.datChietKhau(req.params.id, req.body, nguoiThaoTac(req), "ke_toan"), "Đã cập nhật chiết khấu"),
  chietKhau: wrap((req) => keToan.datChietKhau(req.params.id, req.body, nguoiThaoTac(req), "tiep_sinh"), "Đã cập nhật chiết khấu"),
  // Đào tạo — xếp lớp
  xlLop: wrap((req) => xepLop.danhSachLop(req.query), "Lấy danh sách lớp thành công"),
  xlTaoLop: wrap((req) => xepLop.taoLop(req.body, nguoiThaoTac(req)), "Đã tạo lớp"),
  xlSuaLop: wrap((req) => xepLop.suaLop(req.params.id, req.body), "Đã cập nhật lớp"),
  xlXoaLop: wrap((req) => xepLop.xoaLop(req.params.id), "Đã xoá lớp"),
  xlChiTietLop: wrap((req) => xepLop.chiTietLop(req.params.id), "Lấy lớp thành công"),
  xlDuDieuKien: wrap((req) => xepLop.duDieuKien(req.query), "Lấy danh sách đủ điều kiện thành công"),
  // Vào khóa ô tô: setup GV – xe, xếp lớp theo nhóm GV (5 HV / GV)
  otoXe: wrap((req) => xepLopOto.danhSachXe(req.query.hang), "Lấy danh sách xe thành công"),
  otoGiaoVien: wrap((req) => xepLopOto.danhSachGiaoVien(req.query), "Lấy danh sách giáo viên thành công"),
  otoLuuGiaoVien: wrap((req) => xepLopOto.luuGiaoVien(req.body), "Đã lưu giáo viên – xe"),
  otoXoaGiaoVien: wrap((req) => xepLopOto.xoaGiaoVien(req.params.id), "Đã xoá giáo viên"),
  otoThem: wrap((req) => xepLopOto.themVaoLopOto(req.params.id, req.body, nguoiThaoTac(req)), "Đã đưa học viên vào lớp"),
  otoKiemTra: wrap((req) => xepLopOto.kiemTraLop(req.params.id), "Kiểm tra lớp thành công"),
  otoPhanCong: wrap((req) => xepLopOto.phanCong(req.params.id, req.body, nguoiThaoTac(req)), "Đã cập nhật phân công"),
  otoSuaXe: wrap((req) => xepLopOto.suaXeNhom(req.params.id, req.params.nhomId, req.body), "Đã đổi xe"),
  xlThem: wrap((req) => xepLop.themVaoLop(req.params.id, req.body?.ids, nguoiThaoTac(req)), "Đã đưa học viên vào lớp"),
  xlTraCuu: wrap((req) => xepLop.traCuu(req.query.ma), "Đã tìm thấy hồ sơ"),
  xlDauMoi: wrap(() => xepLop.danhSachDauMoi(), "Lấy danh sách đầu mối thành công"),
  xlLuuDauMoi: wrap((req) => {
    if (!req.body?.ten_cu) canAdmin(req, "thêm CTV");
    return xepLop.luuDauMoi(req.body);
  }, "Đã lưu CTV"),
  // Popup "Danh sách học viên trong lớp"
  lhvDanhSach: wrap((req) => lopHocVien.hocVienLop(req.params.id), "Lấy học viên trong lớp thành công"),
  lhvChiTiet: wrap((req) => lopHocVien.chiTietHocVien(req.params.id), "Lấy thông tin học viên thành công"),
  lhvDaoTao: wrap((req) => lopHocVien.capNhatDaoTao(req.params.id, req.body?.ids, req.body?.trang_thai, nguoiThaoTac(req)), "Đã cập nhật đào tạo"),
  lhvChuyenLop: wrap((req) => lopHocVien.chuyenLop(req.params.id, req.body?.ids, req.body?.lop_moi, nguoiThaoTac(req)), "Đã chuyển lớp"),
  lhvSua: wrap((req) => lopHocVien.suaHocVien(req.params.id, req.body, nguoiThaoTac(req)), "Đã cập nhật học viên"),
  lhvAnh: async (req, res, next) => {
    try {
      const buf = await lopHocVien.anhHocVien(req.params.id, req.query.w);
      if (!buf) return res.status(404).end();
      res.set({ "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" });
      return res.send(buf);
    } catch (err) {
      return next(err);
    }
  },
  lhvExcel: async (req, res, next) => {
    try {
      const f = await lopHocVien.xuatExcel(req.params.id, req.body || {});
      res.set({ "Content-Type": f.type, "Content-Disposition": `attachment; filename="${f.filename}"`, "Access-Control-Expose-Headers": "Content-Disposition" });
      return res.send(f.buffer);
    } catch (err) {
      return next(err);
    }
  },
  xlChiTietDauMoi: wrap((req) => xepLop.chiTietDauMoi(req.query.ten), "Lấy chi tiết đầu mối thành công"),
  xlDoiDauMoi: wrap((req) => xepLop.doiDauMoi(req.body, nguoiThaoTac(req)), "Đã đổi đầu mối"),
  xlSuaHocVienCtv: wrap((req) => service.suaHocVienCtv(req.params.id, req.body, nguoiThaoTac(req)), "Đã cập nhật thông tin học viên"),
  xlXoaHocVienCtv: wrap((req) => service.xoaHocVienCtv(req.body?.ids, nguoiThaoTac(req)), "Đã xoá học viên"),
  xlBoCtv: wrap((req) => {
    canAdmin(req, "bỏ CTV");
    return xepLop.boCtv(req.body);
  }, "Đã bỏ khỏi danh sách CTV"),
  xlQuet: wrap((req) => xepLop.quetQr(req.params.id, req.body?.ma, nguoiThaoTac(req), req.body), "Đã thêm học viên vào lớp"),
  xlBo: wrap((req) => xepLop.boKhoiLop(req.params.id, req.body?.ids, nguoiThaoTac(req)), "Đã bỏ học viên khỏi lớp"),
  xlVaoKhoa: wrap((req) => xepLop.vaoKhoa(req.params.id, nguoiThaoTac(req)), "Đã vào khoá"),
  // Đào tạo — khai giảng
  kgLop: wrap((req) => xepLop.danhSachKhaiGiang(req.query), "Lấy danh sách lớp khai giảng thành công"),
  kgTaoLop: wrap((req) => xepLop.taoLopKhaiGiang(req.body, nguoiThaoTac(req)), "Đã tạo lớp"),
  kgSuaLop: wrap((req) => xepLop.suaKhaiGiang(req.params.id, req.body), "Đã cập nhật lớp"),
  kgKhaiGiang: wrap((req) => xepLop.khaiGiang(req.params.id, nguoiThaoTac(req)), "Đã khai giảng lớp"),
  // Đào tạo — tiến độ đào tạo của lớp
  tdChiTiet: wrap((req) => tienDo.chiTiet(req.params.id), "Lấy tiến độ lớp thành công"),
  tdGoiY: wrap((req) => tienDo.goiY(req.query.hang), "Lấy giáo viên / xe thành công"),
  tdThongTin: wrap((req) => tienDo.luuThongTin(req.params.id, req.body), "Đã lưu"),
  tdTaoNhom: wrap((req) => tienDo.luuNhom(req.params.id, null, req.body), "Đã thêm nhóm"),
  tdSuaNhom: wrap((req) => tienDo.luuNhom(req.params.id, req.params.nhomId, req.body), "Đã cập nhật nhóm"),
  tdLyThuyet: wrap((req) => tienDo.luuLyThuyet(req.params.id, req.body), "Đã lưu giáo viên lý thuyết"),
  tdXoaNhom: wrap((req) => tienDo.xoaNhom(req.params.id, req.params.nhomId), "Đã xoá nhóm"),
  tdGanNhom: wrap((req) => tienDo.ganNhom(req.params.id, req.body), "Đã cập nhật nhóm"),
  tdTuDong: wrap((req) => tienDo.tuDongGhep(req.params.id), "Đã ghép đề xuất"),
  tdUngVien: wrap((req) => tienDo.ungVien(req.params.id, req.query), "OK"),
  tdDieuChinhHv: wrap((req) => tienDo.dieuChinhHocVien(req.params.id, req.body, nguoiThaoTac(req)), "Đã cập nhật học viên"),
  // Danh sách giáo viên (nhập XML của Sở)
  gvDanhSach: wrap((req) => giaoVien.danhSach(req.query), "Lấy danh sách giáo viên thành công"),
  gvMaLp: wrap(async () => ({ ma_gv: await giaoVien.maLpTiepTheo() }), "Mã GV lý thuyết tiếp theo"),
  gvThem: wrap((req) => giaoVien.luu(null, req.body), "Đã thêm giáo viên"),
  gvSua: wrap((req) => giaoVien.luu(req.params.id, req.body), "Đã cập nhật giáo viên"),
  gvNhapXml: wrap((req) => giaoVien.nhapXml(req.file, nguoiThaoTac(req)), "Đã nhập danh sách giáo viên"),
  gvAnh: async (req, res, next) => {
    try {
      const buf = await giaoVien.anh(req.params.id);
      if (!buf) return res.status(404).end();
      res.set({ "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" });
      return res.send(buf);
    } catch (err) {
      return next(err);
    }
  },
  tdDuyetDs: wrap((req) => tienDo.duyetDs(req.params.id, nguoiThaoTac(req), !!req.body?.huy), "Đã cập nhật duyệt danh sách"),
  tdLopLyThuyet: wrap((req) => tienDo.lopLyThuyet(req.params.id, req.body), "Đã cập nhật lớp lý thuyết"),
  tdGvcn: wrap((req) => tienDo.luuGvcn(req.params.id, req.body), "Đã lưu giáo viên chủ nhiệm"),
  tdXacThuc: wrap((req) => tienDo.xacThuc(req.params.id, nguoiThaoTac(req), !!req.body?.huy), "Đã cập nhật xác thực"),
  ocrCccd: wrap((req) => ocr.docAnhCccd(req.files || []), "Đã đọc ảnh CCCD"),
  thongKe: wrap((req) => service.thongKe(req.query), "Lấy thống kê thành công"),
  demCanXuLy: wrap(() => service.demCanXuLy(), "Lấy số hồ sơ cần xử lý thành công"),
  detail: wrap((req) => service.getDetail(req.params.id), "Lấy hồ sơ thành công"),
  create: wrap((req) => service.create(req.body, nguoiThaoTac(req)), "Tiếp nhận hồ sơ thành công"),
  update: wrap((req) => service.update(req.params.id, req.body, nguoiThaoTac(req)), "Cập nhật hồ sơ thành công"),
  anHangDoi: wrap((req) => service.anHangDoi(req.params.id, req.body?.an !== false, nguoiThaoTac(req)), "Đã cập nhật hàng đợi"),
  capNhatAnh: wrap((req) => service.capNhatAnh(req.params.id, req.body?.anh, nguoiThaoTac(req)), "Cập nhật ảnh thành công"),
  duyet: wrap((req) => service.duyet(req.params.id, nguoiThaoTac(req), { xac_nhan: !!req.body?.xac_nhan }), "Duyệt hồ sơ thành công"),
  traBoSung: wrap((req) => service.traBoSung(req.params.id, req.body?.ly_do, nguoiThaoTac(req)), "Đã trả hồ sơ yêu cầu bổ sung"),
  moLai: wrap((req) => service.moLai(req.params.id, nguoiThaoTac(req)), "Đã chuyển hồ sơ về chờ duyệt"),
  danhDauIn: wrap((req) => service.danhDauIn(req.params.id, nguoiThaoTac(req)), "Đã ghi nhận in hồ sơ"),
  chuyenHocPhi: wrap((req) => service.chuyenHocPhi(req.params.id, req.body, nguoiThaoTac(req)), "Đã chuyển học phí"),
  chuyenHang: wrap((req) => service.chuyenHang(req.params.id, req.body, nguoiThaoTac(req)), "Đã chuyển hạng"),
  lichSuChuyenHang: wrap((req) => service.lichSuChuyenHang(req.params.id), "Lấy lịch sử chuyển hạng thành công"),
  anhChuyenHang: wrap((req) => service.anhChuyenHang(req.params.id), "Lấy ảnh minh chứng thành công"),
  chuyenPhiKham: wrap((req) => service.chuyenPhiKham(req.params.id, req.body, nguoiThaoTac(req)), "Đã xử lý phí khám sức khoẻ"),
  boHoc: wrap((req) => service.boHoc(req.params.id, req.body, nguoiThaoTac(req)), "Đã chuyển học viên sang bỏ học"),
  nopKeToanList: wrap((req) => service.danhSachNopKeToan(req.query), "Lấy danh sách nộp kế toán thành công"),
  nopKeToan: wrap((req) => service.nopKeToan(req.body, nguoiThaoTac(req)), "Đã gửi dữ liệu lên kế toán"),
  // Đào tạo gửi kế toán (sau khi nhập DS hàng loạt ở màn Vào khóa)
  xlGuiKeToan: wrap((req) => service.nopKeToan(req.body, nguoiThaoTac(req), { nguon: "dao_tao" }), "Đào tạo đã gửi dữ liệu lên kế toán"),
  daXoa: wrap((req) => service.danhSachDaXoa(req.query), "Lấy danh sách hồ sơ đã xoá thành công"),
  dauMoi: wrap(() => service.danhSachDauMoi(), "Lấy danh sách đầu mối thành công"),
  xoaDauMoi: wrap((req) => service.xoaDauMoi(req.body?.ten), "Đã xoá đầu mối"),
  remove: wrap((req) => service.remove(req.params.id, nguoiThaoTac(req)), "Đã xoá hồ sơ"),
  getCauHinh: wrap(() => service.getCauHinh(), "Lấy cấu hình thành công"),
  saveCauHinh: wrap((req) => service.saveCauHinh(req.body), "Lưu cấu hình thành công"),
  dongBo: wrap((req) => service.dongBoGoogleSheet(req.body, nguoiThaoTac(req)), "Đồng bộ Google Sheet thành công"),
  mauDon: async (req, res, next) => {
    try {
      const [hs, cfg] = await Promise.all([service.getDetail(req.params.id), service.getCauHinh()]);
      // ?file=<tên file> -> biểu mẫu trong thư mục đã chọn của luồng; không có -> mẫu dựng sẵn
      const { buffer, fileName } = req.query.file
        ? await mauDon.taoMauDonFile(String(req.query.file), hs, cfg, { ngay: req.query.ngay })
        : await mauDon.taoMauDon(req.params.mau, hs, cfg, { ngay: req.query.ngay });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${fileName.replace(/[^ -~]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      );
      res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
      return res.send(buffer);
    } catch (err) {
      next(err);
    }
  },
  // Biểu mẫu dựng sẵn nào đã được sửa khác bản gốc
  mauDaSua: wrap(() => mauDon.mauDaSua(), "Lấy trạng thái biểu mẫu thành công"),
  // Bộ biểu mẫu theo thư mục: danh sách của luồng (?luong=moto|oto) hoặc của 1 hồ sơ (?ho_so=id)
  dsBieuMau: wrap(async (req) => {
    if (req.query.ho_so) return mauDon.dsBieuMauCho(await service.getDetail(req.query.ho_so));
    return mauDon.dsBieuMau(String(req.query.luong || ""));
  }, "Lấy danh sách biểu mẫu thành công"),
  taiLenThuMucMau: wrap((req) => {
    canAdmin(req, "cài đặt biểu mẫu");
    return mauDon.taiLenThuMuc(req.body);
  }, "Đã tải thư mục biểu mẫu lên"),
  boThuMucMau: wrap((req) => {
    canAdmin(req, "cài đặt biểu mẫu");
    return mauDon.boThuMuc(String(req.query.luong || ""));
  }, "Đã bỏ thư mục biểu mẫu, dùng lại mẫu mặc định"),
  importExcel: async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ success: false, message: "Vui lòng chọn file Excel" });
      const data = await service.importExcel(req.file.buffer, req.body, nguoiThaoTac(req));
      return responseHelper.success(res, data, "Import hồ sơ thành công");
    } catch (err) {
      next(err);
    }
  },
};
