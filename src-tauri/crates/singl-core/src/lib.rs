//! singl application logic. Nothing here depends on Tauri: the app crate wraps
//! these functions in thin `#[tauri::command]`s and maps [`CoreError`] to its
//! IPC error at the boundary.

pub mod compare;
pub mod agents;
pub mod automation;
pub mod assistant;
pub mod db;
pub mod error;
pub mod flow;
pub mod jobs;
pub mod modules;
pub mod repo;
pub mod twx;
pub mod uitest;
pub mod wc;
pub mod wiki;
pub mod workspace;

pub use error::{CoreError, Result};
pub use sqlx::SqlitePool;
