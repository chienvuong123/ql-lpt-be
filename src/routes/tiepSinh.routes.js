const express = require("express");
const router = express.Router();
const c = require("../controllers/tiepSinh.controller");
const uploadSingle = require("../middlewares/upload.middlewares");
const multer = require("multer");

// Ảnh CCCD (mặt trước + mặt sau) để OCR
const uploadAnhCccd = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 2 },
  fileFilter: (req, file, cb) =>
    /^image\//.test(file.mimetype) ? cb(null, true) : cb(new Error("Chỉ chấp nhận file ảnh")),
}).array("files", 2);

router.get("/thong-ke", c.thongKe);
router.get("/dem-can-xu-ly", c.demCanXuLy);
router.get("/cau-hinh", c.getCauHinh);
router.get("/dau-moi", c.dauMoi);
router.get("/da-xoa", c.daXoa);
router.get("/nop-ke-toan", c.nopKeToanList);
router.post("/nop-ke-toan", c.nopKeToan);
// Phòng kế toán
router.get("/ke-toan/thong-ke", c.ktThongKe);
router.get("/ke-toan/dem-can-xu-ly", c.ktDemCanXuLy);
router.get("/ke-toan/ho-so", c.ktList);
router.get("/ke-toan/so-phieu", c.ktSoPhieu);
router.get("/ke-toan/ho-so/:id", c.ktChiTiet);
router.post("/ke-toan/ho-so/:id/thu-phi", c.ktThuPhi);
router.post("/ke-toan/thu-gop", c.ktThuGop);
router.post("/ke-toan/ho-so/:id/hoan-tac", c.ktHoanTac);
router.get("/ke-toan/ho-so/:id/hoan-tac", c.ktPhieuHoanTac);
router.get("/ke-toan/lich-su-xu-ly", c.ktLichSuXuLy);
router.put("/ke-toan/ho-so/:id/chiet-khau", c.ktChietKhau);
router.get("/ke-toan/bang-gia", c.ktBangGia);
router.get("/ke-toan/bang-gia/lich-su", c.ktLichSuBangGia);
router.post("/ke-toan/bang-gia", c.ktThemBangGia);
router.put("/ke-toan/bang-gia/:id", c.ktSuaBangGia);
router.delete("/ke-toan/bang-gia/:id", c.ktXoaBangGia);
router.get("/ke-toan/dot", c.ktDot);
router.get("/ke-toan/dot-phieu-thu", c.ktPhieuThuDot);
router.get("/ke-toan/dot/:id", c.ktChiTietDot);
router.post("/ke-toan/dot/:id/duyet", c.ktDuyetDot);
router.post("/ke-toan/dot/:id/duyet-bo-hoc", c.ktDuyetBoHoc);
router.get("/ke-toan/chuyen-hang", c.ktChuyenHang);
router.post("/ke-toan/chuyen-hang/:id/duyet", c.ktDuyetChuyenHang);
// Đào tạo — xếp lớp học viên (chỉ HV kế toán đã thu đủ tiền)
router.get("/xep-lop/du-dieu-kien", c.xlDuDieuKien);
router.get("/xep-lop/tra-cuu", c.xlTraCuu);
router.get("/xep-lop/dau-moi", c.xlDauMoi);
router.put("/xep-lop/dau-moi", c.xlLuuDauMoi);
router.get("/xep-lop/dau-moi/chi-tiet", c.xlChiTietDauMoi);
router.post("/xep-lop/dau-moi/doi", c.xlDoiDauMoi);
router.put("/xep-lop/dau-moi/hoc-vien/:id", c.xlSuaHocVienCtv);
router.post("/xep-lop/dau-moi/xoa-hoc-vien", c.xlXoaHocVienCtv);
router.post("/xep-lop/dau-moi/bo-ctv", c.xlBoCtv);
router.get("/xep-lop/lop", c.xlLop);
router.post("/xep-lop/lop", c.xlTaoLop);
router.get("/xep-lop/lop/:id", c.xlChiTietLop);
router.put("/xep-lop/lop/:id", c.xlSuaLop);
router.delete("/xep-lop/lop/:id", c.xlXoaLop);
router.post("/xep-lop/lop/:id/them", c.xlThem);
router.post("/xep-lop/lop/:id/quet", c.xlQuet);
router.post("/xep-lop/lop/:id/bo", c.xlBo);
router.post("/xep-lop/lop/:id/vao-khoa", c.xlVaoKhoa);
router.post("/xep-lop/gui-ke-toan", c.xlGuiKeToan);
// Danh sách giáo viên — file XML DSGV của Sở (~75MB, có ảnh chân dung)
const uploadXmlGv = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (/\.xml$/i.test(file.originalname) ? cb(null, true) : cb(new Error("Chỉ chấp nhận file XML (.xml)"))),
}).single("file");
router.get("/giao-vien", c.gvDanhSach);
router.post("/giao-vien/nhap-xml", uploadXmlGv, c.gvNhapXml);
router.get("/giao-vien/ma-lp-tiep-theo", c.gvMaLp);
router.post("/giao-vien", c.gvThem);
router.put("/giao-vien/:id", c.gvSua);
router.get("/giao-vien/:id/anh", c.gvAnh);
router.get("/xep-lop/oto/xe", c.otoXe);
router.get("/xep-lop/oto/giao-vien", c.otoGiaoVien);
router.put("/xep-lop/oto/giao-vien", c.otoLuuGiaoVien);
router.delete("/xep-lop/oto/giao-vien/:id", c.otoXoaGiaoVien);
router.post("/xep-lop/oto/lop/:id/them", c.otoThem);
router.get("/xep-lop/oto/lop/:id/kiem-tra", c.otoKiemTra);
router.post("/xep-lop/oto/lop/:id/phan-cong", c.otoPhanCong);
router.put("/xep-lop/oto/lop/:id/nhom/:nhomId", c.otoSuaXe);
// Popup "Danh sách học viên trong lớp"
router.get("/xep-lop/lop/:id/hoc-vien", c.lhvDanhSach);
router.post("/xep-lop/lop/:id/dao-tao", c.lhvDaoTao);
router.post("/xep-lop/lop/:id/chuyen-lop", c.lhvChuyenLop);
router.post("/xep-lop/lop/:id/xuat-excel", c.lhvExcel);
router.get("/xep-lop/hoc-vien/:id", c.lhvChiTiet);
router.put("/xep-lop/hoc-vien/:id", c.lhvSua);
router.get("/xep-lop/hoc-vien/:id/anh", c.lhvAnh);
// Đào tạo — khai giảng khoá học
router.get("/khai-giang/lop", c.kgLop);
router.post("/khai-giang/lop", c.kgTaoLop);
router.put("/khai-giang/lop/:id", c.kgSuaLop);
router.post("/khai-giang/lop/:id/khai-giang", c.kgKhaiGiang);
// Đào tạo — tiến độ đào tạo của lớp (ghép giáo viên – xe, xác thực, báo cáo)
router.get("/tien-do/goi-y", c.tdGoiY);
router.get("/tien-do/lop/:id", c.tdChiTiet);
router.put("/tien-do/lop/:id", c.tdThongTin);
router.post("/tien-do/lop/:id/nhom", c.tdTaoNhom);
router.put("/tien-do/lop/:id/nhom/:nhomId", c.tdSuaNhom);
router.delete("/tien-do/lop/:id/nhom/:nhomId", c.tdXoaNhom);
router.put("/tien-do/lop/:id/ly-thuyet", c.tdLyThuyet); // 1 GV lý thuyết phụ trách cả lớp
router.post("/tien-do/lop/:id/gan-nhom", c.tdGanNhom);
router.post("/tien-do/lop/:id/tu-dong-ghep", c.tdTuDong);
router.post("/tien-do/lop/:id/xac-thuc", c.tdXacThuc);
router.post("/tien-do/lop/:id/duyet-ds", c.tdDuyetDs);
router.put("/tien-do/lop/:id/lop-ly-thuyet", c.tdLopLyThuyet);
router.put("/tien-do/lop/:id/gvcn", c.tdGvcn);
router.get("/tien-do/lop/:id/ung-vien", c.tdUngVien);
router.post("/tien-do/lop/:id/hoc-vien", c.tdDieuChinhHv);
router.post("/dau-moi/xoa", c.xoaDauMoi);
router.put("/cau-hinh", c.saveCauHinh);
router.post("/dong-bo-google-sheet", c.dongBo);
router.post("/import-excel", uploadSingle, c.importExcel);
router.post("/ocr-cccd", uploadAnhCccd, c.ocrCccd);

router.get("/ho-so", c.list);
router.post("/ho-so", c.create);
router.get("/ho-so/:id", c.detail);
router.put("/ho-so/:id", c.update);
router.post("/ho-so/:id/an-hang-doi", c.anHangDoi);
router.delete("/ho-so/:id", c.remove);
router.put("/ho-so/:id/anh", c.capNhatAnh);
router.post("/ho-so/:id/duyet", c.duyet);
router.post("/ho-so/:id/tra-bo-sung", c.traBoSung);
router.post("/ho-so/:id/mo-lai", c.moLai);
router.post("/ho-so/:id/in", c.danhDauIn);
router.get("/ho-so/:id/mau-don/:mau", c.mauDon);
router.get("/mau-don-da-sua", c.mauDaSua);
router.get("/bieu-mau", c.dsBieuMau);
router.post("/bieu-mau/tai-len", c.taiLenThuMucMau);
router.delete("/bieu-mau", c.boThuMucMau);
router.post("/ho-so/:id/chuyen-hoc-phi", c.chuyenHocPhi);
router.post("/ho-so/:id/chuyen-hang", c.chuyenHang);
router.get("/ho-so/:id/chuyen-hang", c.lichSuChuyenHang);
router.get("/chuyen-hang/:id/anh", c.anhChuyenHang);
router.post("/ho-so/:id/chuyen-phi-kham", c.chuyenPhiKham);
router.post("/ho-so/:id/bo-hoc", c.boHoc);
router.put("/ho-so/:id/chiet-khau", c.chietKhau);

module.exports = router;
