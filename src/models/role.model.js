const connectSQL = require("../configs/sql");

async function getAll() {
  const pool = await connectSQL();
  const result = await pool.request().query("SELECT * FROM roles WHERE is_active = 1");
  return result.recordset;
}

async function getById(id) {
  const pool = await connectSQL();
  const result = await pool
    .request()
    .input("id", id)
    .query("SELECT * FROM roles WHERE id = @id");
  return result.recordset[0] || null;
}

async function findByName(name) {
  const pool = await connectSQL();
  const result = await pool
    .request()
    .input("name", name)
    .query("SELECT * FROM roles WHERE name = @name");
  return result.recordset[0] || null;
}

// Vai trò FE dùng nhưng DB cũ có thể chưa có (trước đây chỉ thêm bằng script) — tự thêm khi gán cho tài khoản
const ROLE_BO_SUNG = {
  9: { name: "ke_toan", description: "Phòng kế toán" },
};

async function ensureRole(roleId) {
  const id = Number(roleId);
  const info = ROLE_BO_SUNG[id];
  if (!info) return;
  const pool = await connectSQL();
  await pool
    .request()
    .input("id", id)
    .input("name", info.name)
    .input("description", info.description)
    .query(`
      IF NOT EXISTS (SELECT 1 FROM roles WHERE id = @id)
      BEGIN
        IF COLUMNPROPERTY(OBJECT_ID('roles'), 'id', 'IsIdentity') = 1
        BEGIN
          SET IDENTITY_INSERT roles ON;
          INSERT INTO roles (id, name, description, is_active, created_at) VALUES (@id, @name, @description, 1, GETDATE());
          SET IDENTITY_INSERT roles OFF;
        END
        ELSE
          INSERT INTO roles (id, name, description, is_active, created_at) VALUES (@id, @name, @description, 1, GETDATE());
      END
    `);
}

module.exports = {
  ensureRole,
  getAll,
  getById,
  findByName,
};
